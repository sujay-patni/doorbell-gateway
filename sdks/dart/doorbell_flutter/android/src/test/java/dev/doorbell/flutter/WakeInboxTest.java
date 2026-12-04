package dev.doorbell.flutter;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.nio.charset.StandardCharsets;
import java.util.Map;

import org.junit.Test;

public final class WakeInboxTest {
    private long now = 1_000;
    private final WakeInbox inbox = new WakeInbox(() -> now);

    @Test
    public void acceptsOnlyTheFixedProviderPayloads() {
        assertTrue(WakeInbox.isFcmWake(Map.of("wake", "connect")));
        assertFalse(WakeInbox.isFcmWake(Map.of("wake", "connect", "installId", "fake")));
        assertFalse(WakeInbox.isFcmWake(Map.of("wake", "connect ")));
        assertFalse(WakeInbox.isFcmWake(Map.of("other", "connect")));
        assertFalse(WakeInbox.isFcmWake(null));
        assertTrue(WakeInbox.isUnifiedPushWake(bytes("connect")));
        assertFalse(WakeInbox.isUnifiedPushWake(bytes("connect\n")));
        assertFalse(WakeInbox.isUnifiedPushWake(bytes("CONNECT")));
        assertFalse(WakeInbox.isUnifiedPushWake(null));
    }

    @Test
    public void coalescesFreshHintsAndDeliversAtMostOnce() {
        assertTrue(inbox.offer(now));
        assertTrue(inbox.hasPending());
        now += 3_000;
        assertFalse(inbox.offer(now));
        assertTrue(inbox.take());
        assertFalse(inbox.take());
        assertFalse(inbox.offer(now));
        now = 1_000 + WakeInbox.WINDOW_MS;
        assertTrue(inbox.offer(now));
        assertTrue(inbox.take());
    }

    @Test
    public void expiredAndDelayedHintsDoNotWakeOnForegroundReturn() {
        assertTrue(inbox.offer(now));
        now += WakeInbox.WINDOW_MS;
        assertFalse(inbox.hasPending());
        assertFalse(inbox.take());
        assertFalse(inbox.offer(now - WakeInbox.WINDOW_MS));
        assertFalse(inbox.offer(now + 1));
        assertTrue(inbox.offer(now));
        now += WakeInbox.WINDOW_MS - 1;
        assertTrue(inbox.take());
    }

    private static byte[] bytes(String text) {
        return text.getBytes(StandardCharsets.US_ASCII);
    }
}
