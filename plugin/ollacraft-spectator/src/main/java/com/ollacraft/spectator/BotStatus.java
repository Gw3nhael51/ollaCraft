package com.ollacraft.spectator;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

import java.util.Map;

/**
 * Snapshot model parsed from the bot HTTP status endpoint
 */
public class BotStatus {
    public String username = "Ollama";
    public boolean connected;
    public boolean running;
    public long uptimeSeconds = -1L;
    public double health;
    public double food;
    public String dimension = "overworld";
    public int posX;
    public int posY;
    public int posZ;
    public boolean hasPosition;

    public String objectiveId = "-";
    public int objectiveAmount = 1;
    public String nextObjectiveId;
    public String directive = "";

    public int questsDone;
    public int questsTotal;

    public String lastAction = "-";
    public String lastTarget = "none";
    public boolean lastSuccess = true;
    public String decisionSource = "none";

    public int armorPieces;
    public int minArmorDurabilityPct = 100;

    public int deterministicDecisions;
    public int llmDecisions;
    public int recoveries;
    public long totalTokens;

    /**
     * Parse the JSON payload returned by the bot /status endpoint
     * @param raw Raw JSON string from the status API
     * @return Populated BotStatus instance
     */
    public static BotStatus fromJson(String raw) {
        JsonObject root = JsonParser.parseString(raw).getAsJsonObject();
        BotStatus status = new BotStatus();
        status.username = getString(root, "username", "Ollama");
        status.connected = getBool(root, "connected", false);
        status.running = getBool(root, "running", false);
        status.uptimeSeconds = getLong(root, "uptime_seconds", -1L);
        status.health = getDouble(root, "health", 0);
        status.food = getDouble(root, "food", 0);
        status.dimension = getString(root, "dimension", "overworld");

        JsonObject pos = getObj(root, "position");
        if (pos != null) {
            status.hasPosition = true;
            status.posX = (int) Math.round(getDouble(pos, "x", 0));
            status.posY = (int) Math.round(getDouble(pos, "y", 64));
            status.posZ = (int) Math.round(getDouble(pos, "z", 0));
        }

        JsonObject obj = getObj(root, "objective");
        if (obj != null) {
            status.objectiveId = getString(obj, "id", "-");
            status.objectiveAmount = (int) getLong(obj, "amount", 1);
            status.directive = getString(obj, "directive", "");
        }

        if (root.has("quests") && root.get("quests").isJsonArray()) {
            JsonArray quests = root.getAsJsonArray("quests");
            status.questsTotal = quests.size();
            int currentIndex = -1;
            int matchedIndex = -1;
            for (int i = 0; i < quests.size(); i++) {
                JsonElement el = quests.get(i);
                if (!el.isJsonObject()) continue;
                JsonObject q = el.getAsJsonObject();
                if (getBool(q, "done", false)) {
                    status.questsDone++;
                }
                if (currentIndex == -1 && getBool(q, "current", false)) {
                    currentIndex = i;
                }
                if (matchedIndex == -1 && status.objectiveId.equals(getString(q, "id", ""))) {
                    matchedIndex = i;
                }
            }
            int effectiveIndex = currentIndex >= 0 ? currentIndex : matchedIndex;
            for (int i = Math.max(0, effectiveIndex + 1); i < quests.size(); i++) {
                JsonElement el = quests.get(i);
                if (!el.isJsonObject()) continue;
                JsonObject q = el.getAsJsonObject();
                if (!getBool(q, "done", false)) {
                    String candidate = getString(q, "id", "");
                    if (!candidate.isBlank()) {
                        status.nextObjectiveId = candidate;
                        break;
                    }
                }
            }
        }

        JsonObject last = getObj(root, "last_action");
        if (last != null) {
            status.lastAction = getString(last, "action", "-");
            status.lastTarget = getString(last, "target", "none");
            status.lastSuccess = getBool(last, "success", true);
        }
        status.decisionSource = getString(root, "decision_source", "none");

        JsonObject equip = getObj(root, "equipment");
        if (equip != null) {
            for (Map.Entry<String, JsonElement> entry : equip.entrySet()) {
                if (!entry.getValue().isJsonObject()) continue;
                JsonObject item = entry.getValue().getAsJsonObject();
                if (!"offhand".equals(entry.getKey())) {
                    status.armorPieces++;
                }
                JsonObject dur = getObj(item, "durability");
                if (dur != null) {
                    double used = getDouble(dur, "used", 0);
                    double max = getDouble(dur, "max", 0);
                    if (max > 0) {
                        int pct = (int) Math.max(0, Math.round(((max - used) / max) * 100.0));
                        if (pct < status.minArmorDurabilityPct) {
                            status.minArmorDurabilityPct = pct;
                        }
                    }
                }
            }
        }

        JsonObject metrics = getObj(root, "metrics");
        if (metrics != null) {
            status.deterministicDecisions = (int) getLong(metrics, "deterministicDecisions", 0);
            status.llmDecisions = (int) getLong(metrics, "llmDecisions", 0);
            status.recoveries = (int) getLong(metrics, "recoveries", 0);
        }

        JsonObject tokens = getObj(root, "tokens");
        if (tokens != null) {
            status.totalTokens = getLong(tokens, "totalTokens", 0);
        }
        return status;
    }

    /**
     * Read a nested JSON object member safely
     * @param obj Parent JSON object
     * @param key Member key name
     * @return Nested JsonObject or null if absent
     */
    private static JsonObject getObj(JsonObject obj, String key) {
        return obj.has(key) && obj.get(key).isJsonObject() ? obj.getAsJsonObject(key) : null;
    }

    /**
     * Read a string property from a JSON object with fallback
     * @param obj Parent JSON object
     * @param key Member key name
     * @param fallback Default string value
     * @return Extracted string or fallback
     */
    private static String getString(JsonObject obj, String key, String fallback) {
        if (!obj.has(key) || obj.get(key).isJsonNull()) return fallback;
        try {
            return obj.get(key).getAsString();
        } catch (Exception ignored) {
            return fallback;
        }
    }

    /**
     * Read a boolean property from a JSON object with fallback
     * @param obj Parent JSON object
     * @param key Member key name
     * @param fallback Default boolean value
     * @return Extracted boolean or fallback
     */
    private static boolean getBool(JsonObject obj, String key, boolean fallback) {
        if (!obj.has(key) || obj.get(key).isJsonNull()) return fallback;
        try {
            return obj.get(key).getAsBoolean();
        } catch (Exception ignored) {
            return fallback;
        }
    }

    /**
     * Read a long integer property from a JSON object with fallback
     * @param obj Parent JSON object
     * @param key Member key name
     * @param fallback Default long value
     * @return Extracted long or fallback
     */
    private static long getLong(JsonObject obj, String key, long fallback) {
        if (!obj.has(key) || obj.get(key).isJsonNull()) return fallback;
        try {
            return obj.get(key).getAsLong();
        } catch (Exception ignored) {
            return fallback;
        }
    }

    /**
     * Read a floating-point property from a JSON object with fallback
     * @param obj Parent JSON object
     * @param key Member key name
     * @param fallback Default double value
     * @return Extracted double or fallback
     */
    private static double getDouble(JsonObject obj, String key, double fallback) {
        if (!obj.has(key) || obj.get(key).isJsonNull()) return fallback;
        try {
            return obj.get(key).getAsDouble();
        } catch (Exception ignored) {
            return fallback;
        }
    }
}
