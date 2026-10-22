package net.thekellysite.questconquer;

import android.content.Context;
import android.location.Location;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.List;

/**
 * The route being recorded, shared by the recording service (which adds GPS readings) and the plugin
 * (which hands them to the game in batches). Kept in a file as well, so a route survives the app or
 * its service being stopped: Samsung and other phones sometimes kill background apps to save battery,
 * and Android restarts the service, which carries on from the file.
 */
final class RouteStore {
    private static final RouteStore INSTANCE = new RouteStore();
    private static final String FILE = "route-recording.json";
    private static final int SAVE_EVERY = 20;

    static RouteStore get() {
        return INSTANCE;
    }

    private final List<JSONObject> points = new ArrayList<>();
    private String sessionId = null;
    private boolean recording = false;
    private double startedAt = 0;
    private boolean inBackground = false;
    private int unsaved = 0;
    private JSObject stats = emptyStats();
    private boolean loaded = false;
    private boolean savedRecording = false;   // the file said it was recording (the app or service was stopped mid-activity)

    private static JSObject emptyStats() {
        JSObject s = new JSObject();
        s.put("fixes", 0);
        s.put("backgroundFixes", 0);
        s.put("backgrounds", 0);
        s.put("foregrounds", 0);
        s.put("memoryWarnings", 0);
        s.put("errors", 0);
        s.put("lastError", "");
        s.put("lastFixAt", 0);
        s.put("restoredFromFile", false);
        s.put("serviceRestarts", 0);
        return s;
    }

    private void bump(String key) {
        stats.put(key, stats.optInt(key, 0) + 1);
    }

    // --- Recording ---

    synchronized void begin(Context context, String id, boolean resume) {
        loadOnce(context);
        if (!(resume && id != null && id.equals(sessionId))) {
            points.clear();
            stats = emptyStats();
            startedAt = System.currentTimeMillis();
        }
        sessionId = id;
        recording = true;
        save(context);
    }

    synchronized void add(Context context, Location location) {
        if (!recording) return;
        long time = location.getTime();
        if (time < startedAt - 5000) return;   // a cached fix from before this activity
        JSONObject p = new JSONObject();
        try {
            p.put("lat", location.getLatitude());
            p.put("lng", location.getLongitude());
            p.put("acc", location.hasAccuracy() ? location.getAccuracy() : 999);
            p.put("spd", location.hasSpeed() ? location.getSpeed() : -1);
            p.put("t", time);
            p.put("bg", inBackground);
        } catch (JSONException e) {
            return;
        }
        points.add(p);
        bump("fixes");
        if (inBackground) bump("backgroundFixes");
        stats.put("lastFixAt", time);
        if (++unsaved >= SAVE_EVERY) save(context);
    }

    synchronized void stop(Context context) {
        recording = false;
        savedRecording = false;
        save(context);
    }

    synchronized void error(String message) {
        bump("errors");
        stats.put("lastError", message);
    }

    synchronized void setBackground(boolean background) {
        if (background && !inBackground) bump("backgrounds");
        if (!background && inBackground) bump("foregrounds");
        inBackground = background;
    }

    synchronized void serviceRestarted() {
        bump("serviceRestarts");
    }

    synchronized boolean isRecording() {
        return recording;
    }

    // --- For the game ---

    synchronized JSObject read(int from, int max) {
        int start = Math.max(0, from);
        int end = Math.min(points.size(), start + max);
        JSArray slice = new JSArray();
        for (int i = start; i < end; i++) slice.put(points.get(i));
        JSObject result = new JSObject();
        result.put("points", slice);
        result.put("next", end);
        result.put("total", points.size());
        result.put("recording", recording);
        result.put("sessionId", sessionId == null ? JSONObject.NULL : sessionId);
        result.put("stats", stats);
        return result;
    }

    synchronized JSObject status() {
        JSObject result = new JSObject();
        result.put("recording", recording);
        result.put("sessionId", sessionId == null ? JSONObject.NULL : sessionId);
        result.put("total", points.size());
        result.put("startedAt", startedAt);
        result.put("stats", stats);
        return result;
    }

    synchronized void clear(Context context) {
        recording = false;
        savedRecording = false;
        points.clear();
        sessionId = null;
        stats = emptyStats();
        new File(context.getFilesDir(), FILE).delete();
    }

    // --- The file copy ---

    synchronized void save(Context context) {
        unsaved = 0;
        if (sessionId == null && points.isEmpty()) return;
        try {
            JSONObject record = new JSONObject();
            record.put("sessionId", sessionId == null ? JSONObject.NULL : sessionId);
            record.put("recording", recording);
            record.put("startedAt", startedAt);
            record.put("stats", stats);
            record.put("points", new JSONArray(points));
            File tmp = new File(context.getFilesDir(), FILE + ".tmp");
            try (FileOutputStream out = new FileOutputStream(tmp)) {
                out.write(record.toString().getBytes(StandardCharsets.UTF_8));
            }
            tmp.renameTo(new File(context.getFilesDir(), FILE));
        } catch (Exception e) {
            error("Could not save the route: " + e.getMessage());
        }
    }

    /**
     * Load the file once per process (after the app or its service was stopped)
     * @return whether it was recording when it was saved
     */
    synchronized boolean loadOnce(Context context) {
        if (loaded) return savedRecording;
        loaded = true;
        File file = new File(context.getFilesDir(), FILE);
        if (!file.exists()) return false;
        try {
            JSONObject record = new JSONObject(new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8));
            sessionId = record.isNull("sessionId") ? null : record.optString("sessionId", null);
            startedAt = record.optDouble("startedAt", 0);
            JSONObject savedStats = record.optJSONObject("stats");
            stats = savedStats != null ? JSObject.fromJSONObject(savedStats) : emptyStats();
            stats.put("restoredFromFile", true);
            points.clear();
            JSONArray saved = record.optJSONArray("points");
            if (saved != null) for (int i = 0; i < saved.length(); i++) points.add(saved.getJSONObject(i));
            recording = false;   // the caller decides whether to carry on
            savedRecording = record.optBoolean("recording", false);
            return savedRecording;
        } catch (Exception e) {
            error("Could not read the saved route: " + e.getMessage());
            return false;
        }
    }

    synchronized void resumeRecording() {
        recording = true;
    }
}
