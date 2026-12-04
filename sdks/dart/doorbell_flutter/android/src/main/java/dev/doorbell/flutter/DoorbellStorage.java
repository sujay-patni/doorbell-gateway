package dev.doorbell.flutter;

import android.content.Context;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.AtomicFile;
import android.util.Base64;

import java.io.File;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.IOException;
import java.math.BigInteger;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.PrivateKey;
import java.security.Signature;
import java.security.cert.Certificate;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECGenParameterSpec;
import java.util.HashMap;
import java.util.Map;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

final class DoorbellStorage {
    private static final String PROVIDER = "AndroidKeyStore";
    private static final String INSTALL_KEY = "dev.doorbell.install.v1";
    private static final String STORAGE_KEY = "dev.doorbell.storage.v1";
    private static final int NONCE_BYTES = 12;
    private static final int TAG_BYTES = 16;
    private static final byte STORAGE_VERSION = 1;
    private final Context context;

    DoorbellStorage(Context context) {
        this.context = context;
    }

    Map<String, String> publicKey(boolean create) throws GeneralSecurityException, IOException {
        KeyStore keyStore = openKeyStore();
        Certificate certificate = keyStore.getCertificate(INSTALL_KEY);
        if (certificate == null) {
            if (!create || file("registration").getBaseFile().exists()) {
                throw new GeneralSecurityException("Registered install key is unavailable");
            }
            KeyPairGenerator generator = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, PROVIDER);
            generator.initialize(new KeyGenParameterSpec.Builder(INSTALL_KEY, KeyProperties.PURPOSE_SIGN)
                .setAlgorithmParameterSpec(new ECGenParameterSpec("secp256r1"))
                .setDigests(KeyProperties.DIGEST_SHA256)
                .build());
            generator.generateKeyPair();
            certificate = keyStore.getCertificate(INSTALL_KEY);
        }
        if (certificate == null || !(certificate.getPublicKey() instanceof ECPublicKey)) {
            throw new GeneralSecurityException("P-256 public key is unavailable");
        }
        ECPublicKey key = (ECPublicKey) certificate.getPublicKey();
        Map<String, String> jwk = new HashMap<>();
        jwk.put("kty", "EC");
        jwk.put("crv", "P-256");
        jwk.put("x", coordinate(key.getW().getAffineX()));
        jwk.put("y", coordinate(key.getW().getAffineY()));
        return jwk;
    }

    byte[] sign(byte[] message) throws GeneralSecurityException, IOException {
        PrivateKey key = (PrivateKey) openKeyStore().getKey(INSTALL_KEY, null);
        if (key == null) throw new GeneralSecurityException("Install key is unavailable");
        Signature signature = Signature.getInstance("SHA256withECDSA");
        signature.initSign(key);
        signature.update(message);
        return Es256Signature.fromDer(signature.sign());
    }

    String read(String slot) throws GeneralSecurityException, IOException {
        AtomicFile file = file(slot);
        byte[] record;
        try {
            record = file.readFully();
        } catch (FileNotFoundException missing) {
            if (file.getBaseFile().exists()) throw missing;
            return null;
        }
        if (record.length < 1 + NONCE_BYTES + TAG_BYTES || record[0] != STORAGE_VERSION) {
            throw new IOException("Invalid protected record");
        }
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, storageKey(false), new GCMParameterSpec(
            TAG_BYTES * 8, record, 1, NONCE_BYTES));
        cipher.updateAAD(slot.getBytes(StandardCharsets.UTF_8));
        byte[] clear = cipher.doFinal(record, 1 + NONCE_BYTES, record.length - 1 - NONCE_BYTES);
        return new String(clear, StandardCharsets.UTF_8);
    }

    void write(String slot, String value) throws GeneralSecurityException, IOException {
        AtomicFile file = file(slot);
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, storageKey(!file.getBaseFile().exists()));
        cipher.updateAAD(slot.getBytes(StandardCharsets.UTF_8));
        byte[] nonce = cipher.getIV();
        if (nonce.length != NONCE_BYTES) throw new GeneralSecurityException("Unexpected GCM nonce length");
        byte[] encrypted = cipher.doFinal(value.getBytes(StandardCharsets.UTF_8));
        byte[] record = ByteBuffer.allocate(1 + nonce.length + encrypted.length)
            .put(STORAGE_VERSION).put(nonce).put(encrypted).array();
        FileOutputStream stream = file.startWrite();
        try {
            stream.write(record);
            file.finishWrite(stream);
        } catch (IOException | RuntimeException failure) {
            file.failWrite(stream);
            throw failure;
        }
    }

    private AtomicFile file(String slot) {
        if (!"registration".equals(slot) && !"grants".equals(slot)) {
            throw new IllegalArgumentException("Unknown protected storage slot");
        }
        return new AtomicFile(new File(context.getNoBackupFilesDir(), "doorbell-" + slot + ".bin"));
    }

    private static KeyStore openKeyStore() throws GeneralSecurityException, IOException {
        KeyStore keyStore = KeyStore.getInstance(PROVIDER);
        keyStore.load(null);
        return keyStore;
    }

    private static SecretKey storageKey(boolean create) throws GeneralSecurityException, IOException {
        SecretKey key = (SecretKey) openKeyStore().getKey(STORAGE_KEY, null);
        if (key != null) return key;
        if (!create) throw new GeneralSecurityException("Storage key is unavailable");
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, PROVIDER);
        generator.init(new KeyGenParameterSpec.Builder(
            STORAGE_KEY, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setKeySize(256)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .build());
        return generator.generateKey();
    }

    private static String coordinate(BigInteger value) {
        byte[] bytes = value.toByteArray();
        byte[] fixed = new byte[32];
        int length = Math.min(fixed.length, bytes.length);
        System.arraycopy(bytes, bytes.length - length, fixed, fixed.length - length, length);
        return Base64.encodeToString(fixed, Base64.URL_SAFE | Base64.NO_PADDING | Base64.NO_WRAP);
    }
}
