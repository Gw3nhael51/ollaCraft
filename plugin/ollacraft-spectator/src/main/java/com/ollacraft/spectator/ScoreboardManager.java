package com.ollacraft.spectator;

import io.papermc.paper.scoreboard.numbers.NumberFormat;
import net.kyori.adventure.text.Component;
import net.kyori.adventure.text.format.NamedTextColor;
import net.kyori.adventure.text.format.TextDecoration;
import org.bukkit.Bukkit;
import org.bukkit.Location;
import org.bukkit.Statistic;
import org.bukkit.World;
import org.bukkit.entity.Player;
import org.bukkit.event.EventHandler;
import org.bukkit.event.Listener;
import org.bukkit.event.player.PlayerJoinEvent;
import org.bukkit.event.player.PlayerQuitEvent;
import org.bukkit.plugin.java.JavaPlugin;
import org.bukkit.scoreboard.Criteria;
import org.bukkit.scoreboard.DisplaySlot;
import org.bukkit.scoreboard.Objective;
import org.bukkit.scoreboard.Scoreboard;
import org.bukkit.scoreboard.Team;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/**
 * Per-player sidebar scoreboard displaying compact live bot telemetry without flicker
 */
public class ScoreboardManager implements Listener {
    private static final String OBJECTIVE_NAME = "ollacraft";
    private static final String[] ENTRIES = {
            "§0§r", "§1§r", "§2§r", "§3§r", "§4§r", "§5§r", "§6§r",
            "§7§r", "§8§r", "§9§r", "§a§r", "§b§r", "§c§r", "§d§r"
    };

    private static final Map<String, String> QUEST_LABELS = Map.ofEntries(
            Map.entry("wooden_pickaxe", "Pioche en bois"),
            Map.entry("cobblestone", "Pierre"),
            Map.entry("stone_pickaxe", "Pioche en pierre"),
            Map.entry("furnace", "Four"),
            Map.entry("raw_iron", "Fer brut"),
            Map.entry("iron_ingot", "Lingots de fer"),
            Map.entry("iron_pickaxe", "Pioche en fer"),
            Map.entry("iron_sword", "Épée en fer"),
            Map.entry("shield", "Bouclier"),
            Map.entry("iron_helmet", "Casque en fer"),
            Map.entry("iron_chestplate", "Plastron en fer"),
            Map.entry("iron_leggings", "Jambières en fer"),
            Map.entry("iron_boots", "Bottes en fer"),
            Map.entry("bucket", "Seau"),
            Map.entry("water_bucket", "Seau d'eau"),
            Map.entry("flint_and_steel", "Briquet"),
            Map.entry("bed", "Lit de spawn"),
            Map.entry("nether_portal", "Portail du Nether"),
            Map.entry("blaze_rod", "Bâtons de Blaze"),
            Map.entry("blaze_powder", "Poudre de Blaze"),
            Map.entry("ender_pearl", "Perles de l'Ender"),
            Map.entry("ender_eye", "Yeux de l'Ender"),
            Map.entry("bow", "Arc"),
            Map.entry("arrow", "Flèches"),
            Map.entry("end_bed", "Lit (End)"),
            Map.entry("stronghold", "Forteresse (End)"),
            Map.entry("end_portal", "Portail de l'End"),
            Map.entry("ender_dragon", "Ender Dragon")
    );

    private final JavaPlugin plugin;
    private final StatusPoller poller;
    private final Map<UUID, Scoreboard> playerBoards = new HashMap<>();
    private String trackedObjectiveId;
    private long objectiveStartedAtMs;
    private int lastKnownDeaths;
    private long lastKnownPlaySeconds = -1L;

    /**
     * Create a scoreboard manager backed by the API status poller
     * @param plugin Owning Paper plugin instance
     * @param poller Poller providing bot AI metrics
     */
    public ScoreboardManager(JavaPlugin plugin, StatusPoller poller) {
        this.plugin = plugin;
        this.poller = poller;
    }

    /**
     * Enable the sidebar HUD automatically when a human player joins
     * @param event Bukkit player join event
     */
    @EventHandler
    public void onPlayerJoin(PlayerJoinEvent event) {
        Player player = event.getPlayer();
        if (isBot(player)) return;
        if (plugin.getConfig().getBoolean("auto-hud-on-join", true)) {
            Bukkit.getScheduler().runTaskLater(plugin, () -> {
                if (player.isOnline()) enableHud(player);
            }, 20L);
        }
    }

    /**
     * Remove the custom scoreboard when a player disconnects
     * @param event Bukkit player quit event
     */
    @EventHandler
    public void onPlayerQuit(PlayerQuitEvent event) {
        disableHud(event.getPlayer());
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

    /**
     * Attach a dedicated flicker-free sidebar scoreboard to a player
     * @param player Viewer player
     */
    public void enableHud(Player player) {
        if (player == null || !player.isOnline()) return;
        String botName = plugin.getConfig().getString("bot-name", "Ollama");
        refreshTracking(Bukkit.getPlayerExact(botName), poller.getLatestStatus());
        Scoreboard board = playerBoards.get(player.getUniqueId());
        if (board == null) {
            org.bukkit.scoreboard.ScoreboardManager mgr = Bukkit.getScoreboardManager();
            if (mgr == null) return;
            board = mgr.getNewScoreboard();
            Objective obj = board.registerNewObjective(
                    OBJECTIVE_NAME,
                    Criteria.DUMMY,
                    Component.text(botName, NamedTextColor.AQUA, TextDecoration.BOLD)
            );
            obj.setDisplaySlot(DisplaySlot.SIDEBAR);
            obj.numberFormat(NumberFormat.blank());
            for (int i = 0; i < ENTRIES.length; i++) {
                Team team = board.registerNewTeam("line_" + i);
                team.addEntry(ENTRIES[i]);
            }
            playerBoards.put(player.getUniqueId(), board);
        }
        player.setScoreboard(board);
        updatePlayer(player, board);
    }

    /**
     * Restore the main server scoreboard for a player
     * @param player Viewer player
     */
    public void disableHud(Player player) {
        if (player == null) return;
        playerBoards.remove(player.getUniqueId());
        org.bukkit.scoreboard.ScoreboardManager mgr = Bukkit.getScoreboardManager();
        if (mgr != null && player.isOnline()) {
            player.setScoreboard(mgr.getMainScoreboard());
        }
    }

    /**
     * Check whether the sidebar HUD is currently enabled for a player
     * @param playerId Player UUID
     * @return True when the custom scoreboard is active
     */
    public boolean isHudEnabled(UUID playerId) {
        return playerBoards.containsKey(playerId);
    }

    /**
     * Remove all custom scoreboards when disabling the plugin
     */
    public void clearAll() {
        org.bukkit.scoreboard.ScoreboardManager mgr = Bukkit.getScoreboardManager();
        for (UUID id : new ArrayList<>(playerBoards.keySet())) {
            Player player = Bukkit.getPlayer(id);
            if (player != null && player.isOnline() && mgr != null) {
                player.setScoreboard(mgr.getMainScoreboard());
            }
        }
        playerBoards.clear();
    }

    /**
     * Refresh all active player scoreboards
     */
    public void updateAll() {
        String botName = plugin.getConfig().getString("bot-name", "Ollama");
        refreshTracking(Bukkit.getPlayerExact(botName), poller.getLatestStatus());
        for (UUID id : new ArrayList<>(playerBoards.keySet())) {
            Player player = Bukkit.getPlayer(id);
            if (player == null || !player.isOnline()) {
                playerBoards.remove(id);
                continue;
            }
            updatePlayer(player, playerBoards.get(id));
        }
    }

    /**
     * Update cached objective duration, death count, and native playtime statistics
     * @param botPlayer Online Bukkit player for the bot or null
     * @param status Latest API snapshot or null
     */
    private void refreshTracking(Player botPlayer, BotStatus status) {
        if (status != null && status.objectiveId != null && !status.objectiveId.isBlank() && !"-".equals(status.objectiveId)) {
            if (!status.objectiveId.equals(trackedObjectiveId)) {
                trackedObjectiveId = status.objectiveId;
                objectiveStartedAtMs = System.currentTimeMillis();
            }
        }
        if (botPlayer != null && botPlayer.isOnline()) {
            lastKnownDeaths = botPlayer.getStatistic(Statistic.DEATHS);
            lastKnownPlaySeconds = botPlayer.getStatistic(Statistic.PLAY_ONE_MINUTE) / 20L;
        }
    }

    /**
     * Update every sidebar team line for a single viewer
     * @param viewer Online viewer player
     * @param board Scoreboard assigned to the viewer
     */
    private void updatePlayer(Player viewer, Scoreboard board) {
        Objective obj = board.getObjective(OBJECTIVE_NAME);
        if (obj == null) return;

        String botName = plugin.getConfig().getString("bot-name", "Ollama");
        obj.displayName(Component.text(botName, NamedTextColor.AQUA, TextDecoration.BOLD));

        Player botPlayer = Bukkit.getPlayerExact(botName);
        BotStatus status = poller.getLatestStatus();

        List<Component> lines = buildLines(botPlayer, status);
        int maxLines = Math.min(lines.size(), ENTRIES.length);

        for (int i = 0; i < ENTRIES.length; i++) {
            Team team = board.getTeam("line_" + i);
            if (team == null) continue;
            if (i < maxLines) {
                team.prefix(lines.get(i));
                obj.getScore(ENTRIES[i]).setScore(maxLines - i);
            } else {
                board.resetScores(ENTRIES[i]);
            }
        }
    }

    /**
     * Build the compact 8-line sidebar layout from native server state and bot API snapshot
     * @param botPlayer Online Bukkit player for the bot or null
     * @param status Latest API snapshot or null
     * @return Ordered list of Adventure components for the sidebar
     */
    private List<Component> buildLines(Player botPlayer, BotStatus status) {
        List<Component> lines = new ArrayList<>();
        boolean online = (botPlayer != null && botPlayer.isOnline()) || (status != null && status.connected);

        int hp = botPlayer != null && botPlayer.isOnline()
                ? (int) Math.round(botPlayer.getHealth())
                : (status != null ? (int) Math.round(status.health) : 0);
        int food = botPlayer != null && botPlayer.isOnline()
                ? botPlayer.getFoodLevel()
                : (status != null ? (int) Math.round(status.food) : 0);
        NamedTextColor hpColor = hp >= 14 ? NamedTextColor.GREEN : (hp >= 8 ? NamedTextColor.YELLOW : NamedTextColor.RED);
        lines.add(Component.text("\u2764 ", NamedTextColor.RED)
                .append(Component.text(hp + "/20", hpColor))
                .append(Component.text("  ", NamedTextColor.GRAY))
                .append(Component.text("Faim " + food + "/20", NamedTextColor.GOLD)));

        if (!online) {
            lines.add(Component.text("\u27A4 ", NamedTextColor.YELLOW)
                    .append(Component.text("Hors ligne", NamedTextColor.RED)));
        } else if (status == null) {
            lines.add(Component.text("\u27A4 ", NamedTextColor.YELLOW)
                    .append(Component.text("API indisponible", NamedTextColor.RED)));
        } else if (!status.running) {
            lines.add(Component.text("\u27A4 ", NamedTextColor.YELLOW)
                    .append(Component.text(formatObjectiveLabel(status.objectiveId) + " (pause)", NamedTextColor.YELLOW)));
        } else {
            lines.add(Component.text("\u27A4 ", NamedTextColor.YELLOW)
                    .append(Component.text(formatObjectiveLabel(status.objectiveId), NamedTextColor.WHITE)));
        }

        if (status != null) {
            long elapsedSec = objectiveStartedAtMs > 0
                    ? Math.max(0L, (System.currentTimeMillis() - objectiveStartedAtMs) / 1000L)
                    : 0L;
            lines.add(Component.text("  depuis " + formatDuration(elapsedSec), NamedTextColor.GRAY));

            if (status.nextObjectiveId != null && !status.nextObjectiveId.isBlank()) {
                lines.add(Component.text("Ensuite : ", NamedTextColor.GRAY)
                        .append(Component.text(formatObjectiveLabel(status.nextObjectiveId), NamedTextColor.WHITE)));
            }

            lines.add(Component.text("Trame " + status.questsDone + "/" + status.questsTotal, NamedTextColor.GREEN)
                    .append(Component.text(" \u00B7 morts " + lastKnownDeaths, NamedTextColor.GRAY)));
        } else {
            lines.add(Component.text("Morts " + lastKnownDeaths, NamedTextColor.GRAY));
        }

        long playSeconds = lastKnownPlaySeconds >= 0L
                ? lastKnownPlaySeconds
                : (status != null && status.uptimeSeconds >= 0L ? status.uptimeSeconds : 0L);
        lines.add(Component.text("En jeu " + formatDuration(playSeconds), NamedTextColor.GRAY));

        String worldTime = resolveWorldTimeLine(botPlayer);
        if (worldTime != null) {
            lines.add(Component.text(worldTime, NamedTextColor.GRAY));
        }

        String dim = resolveDimension(botPlayer, status);
        NamedTextColor dimColor = "Nether".equals(dim) ? NamedTextColor.GOLD
                : ("End".equals(dim) ? NamedTextColor.LIGHT_PURPLE : NamedTextColor.GRAY);
        String coords = resolveCoords(botPlayer, status);
        lines.add(Component.text(coords, NamedTextColor.WHITE)
                .append(Component.text(" \u00B7 ", NamedTextColor.GRAY))
                .append(Component.text(dim, dimColor)));
        return lines;
    }

    /**
     * Format a quest or Minecraft item identifier into a short French display label
     * @param objectiveId Objective or item identifier
     * @return Truncated human-readable label
     */
    private static String formatObjectiveLabel(String objectiveId) {
        if (objectiveId == null || objectiveId.isBlank()) return "-";
        String known = QUEST_LABELS.get(objectiveId);
        if (known != null) return truncate(known, 24);
        String cleaned = objectiveId.replace('_', ' ').trim();
        if (cleaned.isEmpty()) return "-";
        String capitalized = Character.toUpperCase(cleaned.charAt(0)) + cleaned.substring(1);
        return truncate(capitalized, 24);
    }

    /**
     * Format a duration in seconds as XmYYs below one hour or XhYYm above
     * @param totalSeconds Elapsed duration in seconds
     * @return Compact formatted duration string
     */
    private static String formatDuration(long totalSeconds) {
        long safe = Math.max(0L, totalSeconds);
        if (safe < 3600L) {
            long mins = safe / 60L;
            long secs = safe % 60L;
            return String.format("%dm%02ds", mins, secs);
        }
        long hours = safe / 3600L;
        long mins = (safe % 3600L) / 60L;
        return String.format("%dh%02dm", hours, mins);
    }

    /**
     * Format the current Overworld day counter and 24-hour in-game clock
     * @param botPlayer Online Bukkit player for the bot or null
     * @return Formatted "Jour D, HH:MM" string, or null when no worlds are loaded
     */
    private static String resolveWorldTimeLine(Player botPlayer) {
        World overworld = null;
        for (World w : Bukkit.getWorlds()) {
            if (w.getEnvironment() == World.Environment.NORMAL) {
                overworld = w;
                break;
            }
        }
        if (overworld == null && botPlayer != null && botPlayer.isOnline()) {
            overworld = botPlayer.getWorld();
        }
        if (overworld == null && !Bukkit.getWorlds().isEmpty()) {
            overworld = Bukkit.getWorlds().get(0);
        }
        if (overworld == null) return null;

        long fullTime = overworld.getFullTime();
        long day = (fullTime / 24000L) + 1L;
        long dayTicks = Math.floorMod(fullTime, 24000L);
        long totalMinutes = Math.floorMod(dayTicks + 6000L, 24000L) * 60L / 1000L;
        int hours = (int) (totalMinutes / 60L);
        int minutes = (int) (totalMinutes % 60L);
        return String.format("Jour %d, %02d:%02d", day, hours, minutes);
    }

    /**
     * Resolve the human-readable dimension name from Bukkit or API state
     * @param botPlayer Online Bukkit player for the bot or null
     * @param status Latest API snapshot or null
     * @return Dimension display name
     */
    private static String resolveDimension(Player botPlayer, BotStatus status) {
        if (botPlayer != null && botPlayer.isOnline()) {
            World.Environment env = botPlayer.getWorld().getEnvironment();
            if (env == World.Environment.NETHER) return "Nether";
            if (env == World.Environment.THE_END) return "End";
            return "Overworld";
        }
        if (status != null) {
            if ("the_nether".equals(status.dimension)) return "Nether";
            if ("the_end".equals(status.dimension)) return "End";
        }
        return "Overworld";
    }

    /**
     * Format space-separated integer bot coordinates from Bukkit or API state
     * @param botPlayer Online Bukkit player for the bot or null
     * @param status Latest API snapshot or null
     * @return Formatted "X Y Z" coordinate string
     */
    private static String resolveCoords(Player botPlayer, BotStatus status) {
        if (botPlayer != null && botPlayer.isOnline()) {
            Location loc = botPlayer.getLocation();
            return loc.getBlockX() + " " + loc.getBlockY() + " " + loc.getBlockZ();
        }
        if (status != null && status.hasPosition) {
            return status.posX + " " + status.posY + " " + status.posZ;
        }
        return "? ? ?";
    }

    /**
     * Truncate text to fit cleanly inside the sidebar width
     * @param text Input text
     * @param maxLen Maximum character count
     * @return Truncated string
     */
    private static String truncate(String text, int maxLen) {
        if (text == null || text.length() <= maxLen) return text == null ? "" : text;
        return text.substring(0, maxLen - 3) + "...";
    }
}
