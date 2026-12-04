package dev.doorbell.flutter;

import java.security.SignatureException;

/** Converts the Android signature provider's ASN.1 DER result to JWS r || s. */
final class Es256Signature {
    private Es256Signature() {}

    static byte[] fromDer(byte[] der) throws SignatureException {
        if (der.length < 8 || der.length > 72 || der[0] != 0x30 || der[1] != der.length - 2) {
            throw new SignatureException("Invalid P-256 signature sequence");
        }
        byte[] raw = new byte[64];
        int end = readInteger(der, 2, raw, 0);
        if (readInteger(der, end, raw, 32) != der.length) {
            throw new SignatureException("Unexpected P-256 signature contents");
        }
        return raw;
    }

    private static int readInteger(byte[] der, int start, byte[] raw, int offset) throws SignatureException {
        if (start + 2 >= der.length || der[start] != 0x02) {
            throw new SignatureException("Missing P-256 signature integer");
        }
        int length = der[start + 1] & 0xff;
        int first = start + 2;
        int end = first + length;
        if (length == 0 || length > 33 || end > der.length || der[first] < 0) {
            throw new SignatureException("Invalid P-256 signature integer");
        }
        if (length > 1 && der[first] == 0) {
            if (der[first + 1] >= 0) throw new SignatureException("Non-minimal P-256 signature integer");
            first++;
        }
        int count = end - first;
        if (count > 32) throw new SignatureException("P-256 signature integer is too large");
        System.arraycopy(der, first, raw, offset + 32 - count, count);
        return end;
    }
}
