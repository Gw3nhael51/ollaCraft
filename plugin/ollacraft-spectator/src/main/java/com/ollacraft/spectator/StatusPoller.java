package com.ollacraft.spectator;

import org.bukkit.Bukkit;
import org.bukkit.plugin.java.JavaPlugin;
import org.bukkit.scheduler.BukkitTask;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;

/**
 * Asynchronous poller fetching bot progression snapshots over HTTP
 */
public class StatusPoller {
    private final JavaPlugin plugin;
    private final HttpClient httpClient;
    private BukkitTask task;

    private volatile BotStatus latestStatus;
    private volatile String lastError = "API en attente...";

    /**
     * Create a status poller bound to the plugin configuration
     * @param plugin Owning Paper plugin instance
     */
    public StatusPoller(JavaPlugin plugin) {
        this.plugin = plugin;
        this.httpClient = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(2))
                .build();
    }

    /**
     * Schedule periodic asynchronous polling of the bot status API
     */
    public void start() {
        stop();
        long intervalTicks = Math.max(10L, plugin.getConfig().getLong("poll-interval-ticks", 20L));
        task = Bukkit.getScheduler().runTaskTimerAsynchronously(plugin, this::pollOnce, 5L, intervalTicks);
    }

    /**
     * Cancel the periodic polling task if active
     */
    public void stop() {
        if (task != null) {
            task.cancel();
            task = null;
        }
    }

    /**
     * Return the most recently fetched bot status snapshot
     * @return Latest BotStatus or null when unavailable
     */
    public BotStatus getLatestStatus() {
        return latestStatus;
    }

    /**
     * Return the latest connection or HTTP error message
     * @return Short error text or null when the last poll succeeded
     */
    public String getLastError() {
        return lastError;
    }

    /**
     * Execute one HTTP GET request to the bot status endpoint
     */
    private void pollOnce() {
        String apiUrl = plugin.getConfig().getString("api-url", "");
        String apiKey = plugin.getConfig().getString("api-key", "");
        if (apiUrl == null || apiUrl.isBlank()) {
            lastError = "api-url vide";
            return;
        }
        if (apiKey == null || apiKey.isBlank()) {
            lastError = "api-key manquante";
            return;
        }
        try {
            HttpRequest request = HttpRequest.newBuilder()
                    .uri(URI.create(apiUrl.trim()))
                    .timeout(Duration.ofSeconds(2))
                    .header("X-API-Key", apiKey.trim())
                    .GET()
                    .build();

            HttpResponse<String> response = httpClient.send(request, HttpResponse.BodyHandlers.ofString());
            if (response.statusCode() == 200) {
                latestStatus = BotStatus.fromJson(response.body());
                lastError = null;
            } else if (response.statusCode() == 401) {
                lastError = "Clé API refusée";
            } else {
                lastError = "HTTP " + response.statusCode();
            }
        } catch (Exception ex) {
            lastError = "API hors ligne";
        }
    }
}
