package dev.doorbell.flutter;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.nio.charset.StandardCharsets;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.Signature;
import java.security.SignatureException;
import java.security.spec.ECGenParameterSpec;

import org.junit.Test;

public class Es256SignatureTest {
    @Test
    public void derConvertedToP1363VerifiesWithThePublicKey() throws Exception {
        KeyPairGenerator generator = KeyPairGenerator.getInstance("EC");
        generator.initialize(new ECGenParameterSpec("secp256r1"));
        KeyPair keys = generator.generateKeyPair();
        Signature signer = Signature.getInstance("SHA256withECDSA");
        Signature verifier = Signature.getInstance("SHA256withECDSAinP1363Format");
        for (int i = 0; i < 64; i++) {
            byte[] message = ("synthetic-message-" + i).getBytes(StandardCharsets.UTF_8);
            signer.initSign(keys.getPrivate());
            signer.update(message);
            byte[] raw = Es256Signature.fromDer(signer.sign());
            assertEquals(64, raw.length);
            verifier.initVerify(keys.getPublic());
            verifier.update(message);
            assertTrue(verifier.verify(raw));
        }
    }

    @Test
    public void negativeAndNonMinimalIntegersAreRejected() {
        byte[] negative = {0x30, 6, 2, 1, (byte) 0x80, 2, 1, 42};
        byte[] nonMinimal = {0x30, 7, 2, 2, 0, 42, 2, 1, 42};
        assertThrows(SignatureException.class, () -> Es256Signature.fromDer(negative));
        assertThrows(SignatureException.class, () -> Es256Signature.fromDer(nonMinimal));
    }
}
