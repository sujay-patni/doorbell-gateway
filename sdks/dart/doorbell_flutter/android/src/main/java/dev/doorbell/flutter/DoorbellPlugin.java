package dev.doorbell.flutter;

import android.app.Activity;
import android.os.Handler;
import android.os.Looper;

import androidx.annotation.NonNull;
import androidx.biometric.BiometricManager;
import androidx.biometric.BiometricPrompt;
import androidx.core.content.ContextCompat;
import androidx.fragment.app.FragmentActivity;

import java.util.concurrent.Executors;
import java.util.concurrent.ExecutorService;

import io.flutter.embedding.engine.plugins.FlutterPlugin;
import io.flutter.embedding.engine.plugins.activity.ActivityAware;
import io.flutter.embedding.engine.plugins.activity.ActivityPluginBinding;
import io.flutter.plugin.common.EventChannel;
import io.flutter.plugin.common.MethodCall;
import io.flutter.plugin.common.MethodChannel;

public final class DoorbellPlugin implements FlutterPlugin, ActivityAware, MethodChannel.MethodCallHandler {
    private static final String CHANNEL = "dev.doorbell/android";
    private static final String WAKE_CHANNEL = "dev.doorbell/android/wake";
    private final Handler main = new Handler(Looper.getMainLooper());
    private MethodChannel channel;
    private EventChannel wakeChannel;
    private Runnable wakeListener;
    private ExecutorService storageExecutor;
    private DoorbellStorage storage;
    private Activity activity;
    private BiometricPrompt prompt;
    private MethodChannel.Result pendingAuthentication;

    @Override
    public void onAttachedToEngine(@NonNull FlutterPluginBinding binding) {
        storage = new DoorbellStorage(binding.getApplicationContext());
        storageExecutor = Executors.newSingleThreadExecutor();
        channel = new MethodChannel(binding.getBinaryMessenger(), CHANNEL);
        channel.setMethodCallHandler(this);
        wakeChannel = new EventChannel(binding.getBinaryMessenger(), WAKE_CHANNEL);
        wakeChannel.setStreamHandler(new EventChannel.StreamHandler() {
            @Override
            public void onListen(Object arguments, EventChannel.EventSink events) {
                clearWakeListener();
                Runnable listener = () -> events.success("wake");
                if (DoorbellWakeSignal.attach(listener)) {
                    wakeListener = listener;
                } else {
                    events.error("doorbell_wake_listener", "A Doorbell wake listener is already active.", null);
                }
            }

            @Override
            public void onCancel(Object arguments) {
                clearWakeListener();
            }
        });
    }

    @Override
    public void onDetachedFromEngine(@NonNull FlutterPluginBinding binding) {
        channel.setMethodCallHandler(null);
        wakeChannel.setStreamHandler(null);
        clearWakeListener();
        cancelAuthentication();
        storageExecutor.shutdown();
    }

    private void clearWakeListener() {
        if (wakeListener != null) DoorbellWakeSignal.detach(wakeListener);
        wakeListener = null;
    }

    @Override
    public void onMethodCall(@NonNull MethodCall call, @NonNull MethodChannel.Result result) {
        switch (call.method) {
            case "takeWakeSignal":
                result.success(DoorbellWakeSignal.take(wakeListener));
                break;
            case "authenticate":
                authenticate(result);
                break;
            case "cancelAuthentication":
                cancelAuthentication();
                result.success(null);
                break;
            case "loadInstallKey":
            case "sign":
            case "read":
            case "write":
                storageExecutor.execute(() -> handleStorage(call, result));
                break;
            default:
                result.notImplemented();
        }
    }

    private void handleStorage(MethodCall call, MethodChannel.Result result) {
        try {
            Object value = null;
            switch (call.method) {
                case "loadInstallKey":
                    value = storage.publicKey(Boolean.TRUE.equals(call.argument("create")));
                    break;
                case "sign":
                    value = storage.sign(call.argument("message"));
                    break;
                case "read":
                    value = storage.read(call.argument("slot"));
                    break;
                case "write":
                    storage.write(call.argument("slot"), call.argument("value"));
                    break;
            }
            Object response = value;
            main.post(() -> result.success(response));
        } catch (Exception failure) {
            main.post(() -> result.error("doorbell_storage", "Android could not access Doorbell's protected data.", null));
        }
    }

    private void authenticate(MethodChannel.Result result) {
        if (!(activity instanceof FragmentActivity) || activity.isFinishing() || pendingAuthentication != null) {
            result.success(false);
            return;
        }
        FragmentActivity host = (FragmentActivity) activity;
        int strong = BiometricManager.Authenticators.BIOMETRIC_STRONG;
        if (BiometricManager.from(host).canAuthenticate(strong) != BiometricManager.BIOMETRIC_SUCCESS) {
            result.success(false);
            return;
        }
        pendingAuthentication = result;
        try {
            prompt = new BiometricPrompt(host, ContextCompat.getMainExecutor(host),
                new BiometricPrompt.AuthenticationCallback() {
                    @Override
                    public void onAuthenticationSucceeded(@NonNull BiometricPrompt.AuthenticationResult authentication) {
                        finishAuthentication(result, true);
                    }

                    @Override
                    public void onAuthenticationError(int errorCode, @NonNull CharSequence error) {
                        finishAuthentication(result, false);
                    }
                });
            prompt.authenticate(new BiometricPrompt.PromptInfo.Builder()
                .setTitle("Approve Doorbell connection")
                .setAllowedAuthenticators(strong)
                .setNegativeButtonText("Cancel")
                .build());
        } catch (RuntimeException error) {
            finishAuthentication(result, false);
        }
    }

    private void finishAuthentication(MethodChannel.Result request, boolean verified) {
        if (pendingAuthentication != request) return;
        pendingAuthentication = null;
        prompt = null;
        request.success(verified);
    }

    private void cancelAuthentication() {
        if (pendingAuthentication == null) return;
        BiometricPrompt current = prompt;
        finishAuthentication(pendingAuthentication, false);
        if (current != null) current.cancelAuthentication();
    }

    @Override
    public void onAttachedToActivity(@NonNull ActivityPluginBinding binding) {
        activity = binding.getActivity();
    }

    @Override
    public void onDetachedFromActivity() {
        cancelAuthentication();
        activity = null;
    }

    @Override
    public void onDetachedFromActivityForConfigChanges() {
        onDetachedFromActivity();
    }

    @Override
    public void onReattachedToActivityForConfigChanges(@NonNull ActivityPluginBinding binding) {
        onAttachedToActivity(binding);
    }
}
