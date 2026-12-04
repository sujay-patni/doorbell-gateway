package dev.doorbell.flutter;

import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Map;

/** One short-lived indication, confined to the main looper by the Android bridge. */
final class WakeInbox {
    static final long WINDOW_MS = 15_000;
    private static final byte[] CONNECT = "connect".getBytes(StandardCharsets.US_ASCII);
    interface Clock {
        long elapsedMillis();
    }

    private final Clock clock;
    private long lastAccepted = -1;
    private boolean pending;

    WakeInbox(Clock clock) {
        this.clock = clock;
    }

    static boolean isFcmWake(Map<String, String> data) {
        return data != null && data.size() == 1 && "connect".equals(data.get("wake"));
    }

    static boolean isUnifiedPushWake(byte[] decryptedMessage) {
        return Arrays.equals(CONNECT, decryptedMessage);
    }

    boolean offer(long receivedAt) {
        long now = clock.elapsedMillis();
        if (receivedAt < 0 || receivedAt > now || now - receivedAt >= WINDOW_MS
                || (lastAccepted >= 0 && receivedAt - lastAccepted < WINDOW_MS)) {
            return false;
        }
        lastAccepted = receivedAt;
        pending = true;
        return true;
    }

    boolean hasPending() {
        if (pending && clock.elapsedMillis() - lastAccepted >= WINDOW_MS) pending = false;
        return pending;
    }

    boolean take() {
        if (!hasPending()) return false;
        pending = false;
        return true;
    }
}
