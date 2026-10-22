package net.thekellysite.questconquer;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Build;
import android.os.Bundle;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;

import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;

/**
 * Records GPS while an activity is being recorded, including with the screen off or the app in the
 * background. Android only allows that from a foreground service, which shows a notification for as
 * long as it runs. A partial wake lock keeps the processor handling GPS while the screen is off.
 *
 * If the phone kills the service (Samsung's battery management, for example), Android restarts it
 * (START_STICKY) and it carries on from the route saved in RouteStore's file.
 */
public class RouteRecorderService extends Service implements LocationListener {
    static final String CHANNEL_ID = "recording";
    static final int NOTIFICATION_ID = 4711;
    private static final long WAKE_LOCK_MAX_MS = 9L * 60 * 60 * 1000;   // the 8-hour activity limit, plus an hour

    private LocationManager locationManager;
    private PowerManager.WakeLock wakeLock;

    @Override
    public void onCreate() {
        super.onCreate();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(CHANNEL_ID, "Recording an activity", NotificationManager.IMPORTANCE_LOW);
            channel.setDescription("Shown while QuestConquer records your route");
            getSystemService(NotificationManager.class).createNotificationChannel(channel);
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        RouteStore store = RouteStore.get();
        if (intent == null) {
            // Restarted by Android after the service was stopped: carry on if it was recording
            boolean wasRecording = store.loadOnce(this);
            if (!wasRecording && !store.isRecording()) {
                stopSelf();
                return START_NOT_STICKY;
            }
            store.resumeRecording();
            store.serviceRestarted();
        }

        Intent open = new Intent(this, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent tap = PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification notification = new NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("Recording your route")
            .setContentText("QuestConquer is recording your activity. Open the game to stop.")
            .setSmallIcon(R.drawable.ic_stat_recording)
            .setOngoing(true)
            .setContentIntent(tap)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .build();
        ServiceCompat.startForeground(this, NOTIFICATION_ID, notification,
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q ? ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION : 0);

        if (wakeLock == null) {
            PowerManager power = (PowerManager) getSystemService(POWER_SERVICE);
            wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "QuestConquer:recording");
            wakeLock.acquire(WAKE_LOCK_MAX_MS);
        }
        if (locationManager == null) {
            locationManager = (LocationManager) getSystemService(LOCATION_SERVICE);
            try {
                locationManager.requestLocationUpdates(LocationManager.GPS_PROVIDER, 1000L, 0f, this, Looper.getMainLooper());
            } catch (SecurityException e) {
                store.error("Location permission was removed");
                stopSelf();
                return START_NOT_STICKY;
            } catch (IllegalArgumentException e) {
                store.error("This phone has no GPS");
                stopSelf();
                return START_NOT_STICKY;
            }
        }
        return START_STICKY;
    }

    @Override
    public void onLocationChanged(Location location) {
        RouteStore.get().add(this, location);
    }

    // Older Android versions need these (no default methods before Android 11)
    @Override
    public void onStatusChanged(String provider, int status, Bundle extras) {}

    @Override
    public void onProviderEnabled(String provider) {}

    @Override
    public void onProviderDisabled(String provider) {
        RouteStore.get().error("Location was turned off");
    }

    @Override
    public void onDestroy() {
        if (locationManager != null) locationManager.removeUpdates(this);
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        RouteStore.get().save(this);
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
