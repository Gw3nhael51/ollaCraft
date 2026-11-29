package com.ollacraft.spectator;

import net.kyori.adventure.text.Component;
import net.kyori.adventure.text.format.NamedTextColor;
import org.bukkit.Bukkit;
import org.bukkit.GameMode;
import org.bukkit.entity.Entity;
import org.bukkit.entity.Player;
import org.bukkit.event.EventHandler;
import org.bukkit.event.Listener;
import org.bukkit.event.player.PlayerChangedWorldEvent;
import org.bukkit.event.player.PlayerJoinEvent;
import org.bukkit.event.player.PlayerQuitEvent;
import org.bukkit.event.player.PlayerRespawnEvent;
import org.bukkit.plugin.java.JavaPlugin;
import org.bukkit.scheduler.BukkitTask;

import java.util.HashSet;
import java.util.Set;
import java.util.UUID;

/**
 * Listener and watchdog keeping spectator viewers attached to the bot across deaths and portals
 */
public class SpectatorFollowManager implements Listener {
    private static final double MAX_SPECTATE_DISTANCE_SQ = 48.0 * 48.0;

    private final JavaPlugin plugin;
    private final ScoreboardManager scoreboardManager;
    private final Set<UUID> followers = new HashSet<>();
    private BukkitTask watchdogTask;

    /**
     * Create a spectator follow manager
     * @param plugin Owning Paper plugin instance
     * @param scoreboardManager Scoreboard manager for join/quit lifecycle hooks
     */
    public SpectatorFollowManager(JavaPlugin plugin, ScoreboardManager scoreboardManager) {
        this.plugin = plugin;
        this.scoreboardManager = scoreboardManager;
    }

    /**
     * Start the periodic task verifying spectator attachments
     */
    public void start() {
        stop();
        watchdogTask = Bukkit.getScheduler().runTaskTimer(plugin, this::tickFollowers, 20L, 20L);
    }

    /**
     * Stop the periodic spectator watchdog task
     */
    public void stop() {
        if (watchdogTask != null) {
            watchdogTask.cancel();
            watchdogTask = null;
        }
    }

    /**
     * Check whether a player currently has auto-follow enabled
     * @param playerId Player UUID
     * @return True when following the bot
     */
    public boolean isFollowing(UUID playerId) {
        return followers.contains(playerId);
    }

    /**
     * Enable automatic spectator following for a player
     * @param player Target viewer player
     */
    public void enableFollow(Player player) {
        if (isBot(player)) return;
        followers.add(player.getUniqueId());
        attachFollower(player);
    }

    /**
     * Disable automatic spectator following and release camera target
     * @param player Target viewer player
     */
    public void disableFollow(Player player) {
        followers.remove(player.getUniqueId());
        if (player.isOnline() && player.getGameMode() == GameMode.SPECTATOR) {
            player.setSpectatorTarget(null);
        }
    }

    /**
     * Handle player join to attach HUD and auto-follow or reattach followers when the bot joins
     * @param event Bukkit player join event
     */
    @EventHandler
    public void onPlayerJoin(PlayerJoinEvent event) {
        Player player = event.getPlayer();
        if (isBot(player)) {
            scheduleReattachAll(10L);
            return;
        }
        if (plugin.getConfig().getBoolean("auto-hud-on-join", true)) {
            Bukkit.getScheduler().runTaskLater(plugin, () -> {
                if (player.isOnline()) scoreboardManager.enableHud(player);
            }, 20L);
        }
        if (plugin.getConfig().getBoolean("auto-follow-on-join", true)) {
            followers.add(player.getUniqueId());
            // Delay briefly so AuthMe and initial spawn complete before entering spectator mode
            Bukkit.getScheduler().runTaskLater(plugin, () -> {
                if (player.isOnline() && followers.contains(player.getUniqueId())) {
                    attachFollower(player);
                }
            }, 40L);
        }
    }

    /**
     * Reattach all active followers after the bot respawns
     * @param event Bukkit player respawn event
     */
    @EventHandler
    public void onPlayerRespawn(PlayerRespawnEvent event) {
        if (isBot(event.getPlayer())) {
            scheduleReattachAll(5L);
        }
    }

    /**
     * Reattach all active followers after the bot changes dimension
     * @param event Bukkit world change event
     */
    @EventHandler
    public void onPlayerChangedWorld(PlayerChangedWorldEvent event) {
        if (isBot(event.getPlayer())) {
            scheduleReattachAll(5L);
        }
    }

    /**
     * Clean up follow state and custom scoreboard when a player disconnects
     * @param event Bukkit player quit event
     */
    @EventHandler
    public void onPlayerQuit(PlayerQuitEvent event) {
        UUID id = event.getPlayer().getUniqueId();
        followers.remove(id);
        scoreboardManager.disableHud(event.getPlayer());
    }

    /**
     * Schedule reattachment of all active followers after a short tick delay
     * @param delayTicks Delay in server ticks
     */
    public void scheduleReattachAll(long delayTicks) {
        Bukkit.getScheduler().runTaskLater(plugin, this::tickFollowers, delayTicks);
    }

    /**
     * Verify and restore spectator attachment for every registered follower
     */
    private void tickFollowers() {
        for (UUID id : new HashSet<>(followers)) {
            Player follower = Bukkit.getPlayer(id);
            if (follower == null || !follower.isOnline()) {
                followers.remove(id);
                continue;
            }
            attachFollower(follower);
        }
    }

    /**
     * Switch a follower into spectator mode, teleport across worlds or long distances, and lock onto the bot
     * @param follower Viewer player to attach
     */
    private void attachFollower(Player follower) {
        String botName = plugin.getConfig().getString("bot-name", "Ollama");
        Player bot = Bukkit.getPlayerExact(botName);
        if (bot == null || !bot.isOnline() || bot.isDead()) {
            return;
        }
        if (follower.getUniqueId().equals(bot.getUniqueId())) {
            followers.remove(follower.getUniqueId());
            return;
        }

        if (follower.getGameMode() != GameMode.SPECTATOR) {
            follower.setGameMode(GameMode.SPECTATOR);
        }

        boolean sameWorld = follower.getWorld().equals(bot.getWorld());
        boolean farAway = !sameWorld || follower.getLocation().distanceSquared(bot.getLocation()) > MAX_SPECTATE_DISTANCE_SQ;
        if (farAway) {
            follower.teleport(bot.getLocation());
            Bukkit.getScheduler().runTaskLater(plugin, () -> {
                if (follower.isOnline() && bot.isOnline() && !bot.isDead() && followers.contains(follower.getUniqueId())) {
                    if (follower.getGameMode() != GameMode.SPECTATOR) {
                        follower.setGameMode(GameMode.SPECTATOR);
                    }
                    follower.setSpectatorTarget(bot);
                }
            }, 3L);
            return;
        }

        Entity target = follower.getSpectatorTarget();
        if (target == null || !target.getUniqueId().equals(bot.getUniqueId())) {
            follower.setSpectatorTarget(bot);
        }
    }

    /**
     * Send the current follow state to a player in chat
     * @param player Viewer player
     */
    public void sendStatus(Player player) {
        boolean active = isFollowing(player.getUniqueId());
        String botName = plugin.getConfig().getString("bot-name", "Ollama");
        player.sendMessage(Component.text("[OllaCraft] Suivi de " + botName + " : " + (active ? "ON" : "OFF"),
                active ? NamedTextColor.GREEN : NamedTextColor.YELLOW));
    }

    /**
     * Check whether a Bukkit player matches the configured bot username
     * @param player Candidate player
     * @return True when the player is the tracked bot
     */
    private boolean isBot(Player player) {
        String botName = plugin.getConfig().getString("bot-name", "Ollama");
        return player != null && player.getName().equalsIgnoreCase(botName);
    }
}
