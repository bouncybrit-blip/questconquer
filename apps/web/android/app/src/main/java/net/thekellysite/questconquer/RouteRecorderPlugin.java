package net.thekellysite.questconquer;

import android.Manifest;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;

import androidx.core.content.ContextCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/**
 * The game's route recorder on Android, with the same interface as the iPhone's
 * (ios/App/App/RouteRecorderPlugin.swift; apps/web/src/native.js uses it):
 *
 *   RouteRecorder.start({ sessionId, resume })  → { recording }   asks for location (and notification) permission
 *   RouteRecorder.read({ from })                → { points: [{ lat, lng, acc, spd, t, bg }], next, total, recording, sessionId, stats }
 *   RouteRecorder.stop()                        → { total, stats }
 *   RouteRecorder.status()                      → { recording, sessionId, total, startedAt, stats, authorization,
 *                                                   batteryOptimized, manufacturer }
 *   RouteRecorder.clear()
 *   RouteRecorder.openSettings()                the app's settings page
 *   RouteRecorder.openBatterySettings()         asks to let the app run in the background (Samsung and others
 *                                                stop background apps to save battery)
 * Errors: code "NOT_AUTHORIZED" when location is off for the app.
 */
@CapacitorPlugin(
    name = "RouteRecorder",
    permissions = {
        @Permission(alias = "location", strings = { Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION }),
        @Permission(alias = "notifications", strings = { Manifest.permission.POST_NOTIFICATIONS })
    }
)
public class RouteRecorderPlugin extends Plugin {
    private static final int MAX_PER_READ = 5000;

    @Override
    public void load() {
        // After the app was closed: the route saved before (not recording unless the service carried on)
        RouteStore.get().loadOnce(getContext());
    }

    @Override
    protected void handleOnPause() {
        RouteStore.get().setBackground(true);
    }

    @Override
    protected void handleOnResume() {
        RouteStore.get().setBackground(false);
    }

    @PluginMethod
    public void start(PluginCall call) {
        if (getPermissionState("location") != PermissionState.GRANTED) {
            requestPermissionForAlias("location", call, "afterLocationPermission");
            return;
        }
        afterLocationPermission(call);
    }

    @PermissionCallback
    private void afterLocationPermission(PluginCall call) {
        if (getPermissionState("location") != PermissionState.GRANTED) {
            call.reject("Location is off for QuestConquer", "NOT_AUTHORIZED");
            return;
        }
        // Android 13+: the recording notification needs permission to show (recording works either way)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && getPermissionState("notifications") == PermissionState.PROMPT) {
            requestPermissionForAlias("notifications", call, "afterNotificationPermission");
            return;
        }
        begin(call);
    }

    @PermissionCallback
    private void afterNotificationPermission(PluginCall call) {
        begin(call);
    }

    private void begin(PluginCall call) {
        RouteStore.get().begin(getContext(), call.getString("sessionId"), Boolean.TRUE.equals(call.getBoolean("resume", false)));
        Intent service = new Intent(getContext(), RouteRecorderService.class);
        try {
            ContextCompat.startForegroundService(getContext(), service);
        } catch (Exception e) {
            RouteStore.get().error("Could not start recording: " + e.getMessage());
            call.reject("Could not start recording: " + e.getMessage());
            return;
        }
        JSObject result = new JSObject();
        result.put("recording", true);
        call.resolve(result);
    }

    @PluginMethod
    public void read(PluginCall call) {
        call.resolve(RouteStore.get().read(call.getInt("from", 0), MAX_PER_READ));
    }

    @PluginMethod
    public void stop(PluginCall call) {
        getContext().stopService(new Intent(getContext(), RouteRecorderService.class));
        RouteStore.get().stop(getContext());
        call.resolve(RouteStore.get().status());
    }

    @PluginMethod
    public void status(PluginCall call) {
        JSObject result = RouteStore.get().status();
        result.put("authorization", getPermissionState("location") == PermissionState.GRANTED ? "whenInUse" : "denied");
        result.put("batteryOptimized", !isIgnoringBatteryOptimizations());
        result.put("manufacturer", Build.MANUFACTURER);
        call.resolve(result);
    }

    @PluginMethod
    public void clear(PluginCall call) {
        getContext().stopService(new Intent(getContext(), RouteRecorderService.class));
        RouteStore.get().clear(getContext());
        call.resolve();
    }

    @PluginMethod
    public void openSettings(PluginCall call) {
        Intent intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + getContext().getPackageName()));
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(intent);
        call.resolve();
    }

    @PluginMethod
    public void openBatterySettings(PluginCall call) {
        Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + getContext().getPackageName()));
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            getContext().startActivity(intent);
        } catch (Exception e) {
            // Some phones don't offer the direct request: open the app's settings instead
            openSettings(call);
            return;
        }
        call.resolve();
    }

    private boolean isIgnoringBatteryOptimizations() {
        PowerManager power = (PowerManager) getContext().getSystemService(android.content.Context.POWER_SERVICE);
        return power != null && power.isIgnoringBatteryOptimizations(getContext().getPackageName());
    }
}
