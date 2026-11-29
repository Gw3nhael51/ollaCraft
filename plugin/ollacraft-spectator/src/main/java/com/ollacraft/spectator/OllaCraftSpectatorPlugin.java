package com.ollacraft.spectator;

import net.kyori.adventure.text.Component;
import net.kyori.adventure.text.format.NamedTextColor;
import org.bukkit.Bukkit;
import org.bukkit.command.Command;
import org.bukkit.command.CommandSender;
import org.bukkit.command.PluginCommand;
import org.bukkit.entity.Player;
import org.bukkit.plugin.java.JavaPlugin;
import org.bukkit.scheduler.BukkitTask;

import java.util.List;

/**
 * Paper plugin entry point managing the right-side live bot stats scoreboard
 */
public class OllaCraftSpectatorPlugin extends JavaPlugin {
    private StatusPoller statusPoller;
    private ScoreboardManager scoreboardManager;
    private BukkitTask scoreboardTask;

    /**
     * Initialize plugin configuration, API poller, scoreboard manager, and listeners
     */
    @Override
    public void onEnable() {
        saveDefaultConfig();

        statusPoller = new StatusPoller(this);
        scoreboardManager = new ScoreboardManager(this, statusPoller);

        getServer().getPluginManager().registerEvents(scoreboardManager, this);

        statusPoller.start();
        scoreboardTask = Bukkit.getScheduler().runTaskTimer(this, () -> scoreboardManager.updateAll(), 20L, 20L);

        registerCommand("ollahud");

        String botName = getConfig().getString("bot-name", "Ollama");
        boolean autoHud = getConfig().getBoolean("auto-hud-on-join", true);
        if (autoHud) {
            for (Player online : Bukkit.getOnlinePlayers()) {
                if (online.getName().equalsIgnoreCase(botName)) continue;
                scoreboardManager.enableHud(online);
            }
        }

        getLogger().info("OllaCraftSpectator enabled for bot '" + botName + "'.");
    }

    /**
     * Stop scheduled tasks and restore default scoreboards on plugin shutdown
     */
    @Override
    public void onDisable() {
        if (scoreboardTask != null) {
            scoreboardTask.cancel();
            scoreboardTask = null;
        }
        if (statusPoller != null) statusPoller.stop();
        if (scoreboardManager != null) scoreboardManager.clearAll();
    }

    /**
     * Bind executor and tab completer for a declared plugin command
     * @param name Command name defined in plugin.yml
     */
    private void registerCommand(String name) {
        PluginCommand cmd = getCommand(name);
        if (cmd != null) {
            cmd.setExecutor(this);
            cmd.setTabCompleter(this);
        }
    }

    /**
     * Handle the /ollahud player and console command
     * @param sender Command sender
     * @param command Executed command
     * @param label Alias used
     * @param args Command arguments
     * @return True when the command was handled
     */
    @Override
    public boolean onCommand(CommandSender sender, Command command, String label, String[] args) {
        String cmd = command.getName().toLowerCase();
        if (!"ollahud".equals(cmd)) {
            return false;
        }

        if (args.length > 0 && "reload".equalsIgnoreCase(args[0])) {
            reloadConfig();
            statusPoller.start();
            sender.sendMessage(Component.text("[OllaCraft] Configuration rechargée.", NamedTextColor.AQUA));
            return true;
        }

        if (!(sender instanceof Player player)) {
            sender.sendMessage("Cette commande doit être exécutée par un joueur.");
            return true;
        }

        String mode = args.length > 0 ? args[0].toLowerCase() : "toggle";
        boolean enable = switch (mode) {
            case "on", "true" -> true;
            case "off", "false" -> false;
            default -> !scoreboardManager.isHudEnabled(player.getUniqueId());
        };
        if (enable) {
            scoreboardManager.enableHud(player);
        } else {
            scoreboardManager.disableHud(player);
        }
        player.sendMessage(Component.text("[OllaCraft] Scoreboard : " + (enable ? "ON" : "OFF"),
                enable ? NamedTextColor.GREEN : NamedTextColor.YELLOW));
        return true;
    }

    /**
     * Provide tab completion suggestions for /ollahud
     * @param sender Command sender
     * @param command Executed command
     * @param alias Alias used
     * @param args Current command arguments
     * @return List of matching argument suggestions
     */
    @Override
    public List<String> onTabComplete(CommandSender sender, Command command, String alias, String[] args) {
        if (args.length == 1 && "ollahud".equals(command.getName().toLowerCase())) {
            return List.of("on", "off", "reload");
        }
        return List.of();
    }
}
