package dev.doorbell.flutter;

import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;

import java.util.Map;

/** Entry points for app-owned, trusted Android push provider callbacks. */
public final class DoorbellWakeSignal {
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static final WakeInbox INBOX = new WakeInbox(SystemClock::elapsedRealtime);
    private static Runnable listener;

    private DoorbellWakeSignal() {}

    /** Offers an FCM data message. True means this was a valid wake payload. */
    public static boolean offerFcmData(Map<String, String> data) {
        if (!WakeInbox.isFcmWake(data)) return false;
        offer();
        return true;
    }

    /** Offers the message after the host's UnifiedPush client has decrypted it. */
    public static boolean offerUnifiedPushMessage(byte[] decryptedMessage) {
        if (!WakeInbox.isUnifiedPushWake(decryptedMessage)) return false;
        offer();
        return true;
    }

    private static void offer() {
        long receivedAt = SystemClock.elapsedRealtime();
        MAIN.post(() -> {
            if (INBOX.offer(receivedAt) && listener != null) listener.run();
        });
    }

    /** All listener operations are called from Flutter's main-looper handlers. */
    static boolean attach(Runnable next) {
        if (listener != null) return false;
        listener = next;
        if (INBOX.hasPending()) next.run();
        return true;
    }

    static void detach(Runnable previous) {
        if (listener == previous) listener = null;
    }

    static boolean take(Runnable owner) {
        return owner != null && listener == owner && INBOX.take();
    }
}
