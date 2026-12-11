package io.github.corematch.vicar;

import com.google.gson.Gson;
import com.google.inject.Inject;
import com.velocitypowered.api.command.SimpleCommand;
import com.velocitypowered.api.event.Subscribe;
import com.velocitypowered.api.event.proxy.ProxyInitializeEvent;
import com.velocitypowered.api.event.proxy.ProxyShutdownEvent;
import com.velocitypowered.api.plugin.Plugin;
import com.velocitypowered.api.plugin.annotation.DataDirectory;
import com.velocitypowered.api.proxy.Player;
import com.velocitypowered.api.proxy.ProxyServer;
import com.velocitypowered.api.scheduler.ScheduledTask;
import net.kyori.adventure.text.Component;
import org.slf4j.Logger;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.Arrays;
import java.util.Collection;
import java.util.List;
import java.util.Map;
import java.util.Properties;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.Semaphore;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.stream.Collectors;

@Plugin(id = "vicar", name = "Vicar", version = "1.0.0")
public final class VicarPlugin {
    private final ProxyServer proxy;
    private final Logger logger;
    private final Path dataDirectory;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(2)).build();
    private final Gson gson = new Gson();
    private final AtomicBoolean polling = new AtomicBoolean();
    private final Semaphore submissions = new Semaphore(4);
    private final AtomicBoolean pollFailure = new AtomicBoolean();
    private ScheduledTask poller;
    private URI chatURL;
    private Set<String> servers;
    private String authorization;

    @Inject
    public VicarPlugin(ProxyServer proxy, Logger logger, @DataDirectory Path dataDirectory) {
        this.proxy = proxy;
        this.logger = logger;
        this.dataDirectory = dataDirectory;
    }

    @Subscribe
    public void initialize(ProxyInitializeEvent ignored) {
        try {
            Properties config = readConfig();
            if (!"true".equals(config.getProperty("enabled"))) return;
            configure(config);
            var commands = proxy.getCommandManager();
            if (commands.hasCommand("vicar")) throw new IllegalArgumentException("The /vicar command is already registered");
            var command = commands.metaBuilder("vicar").plugin(this);
            if (!commands.hasCommand("bb")) command.aliases("bb");
            commands.register(command.build(), new RelayCommand());
            poller = proxy.getScheduler().buildTask(this, this::poll).repeat(Duration.ofSeconds(1)).schedule();
        } catch (IOException | IllegalArgumentException error) {
            logger.error("Vicar chat configuration failed: {}", error.getMessage());
        }
    }

    @Subscribe
    public void shutdown(ProxyShutdownEvent ignored) {
        if (poller != null) poller.cancel();
    }

    private Properties readConfig() throws IOException {
        Files.createDirectories(dataDirectory);
        Path path = dataDirectory.resolve("chat.properties");
        if (Files.notExists(path)) {
            Path legacy = dataDirectory.resolveSibling("botbridge").resolve("chat.properties");
            if (Files.exists(legacy)) {
                Files.copy(legacy, path);
            } else {
                try (var defaults = VicarPlugin.class.getResourceAsStream("/chat.properties")) {
                    if (defaults == null) throw new IOException("Missing default chat configuration");
                    Files.copy(defaults, path);
                }
            }
        }
        var config = new Properties();
        try (var input = Files.newBufferedReader(path)) {
            config.load(input);
        }
        return config;
    }

    private void configure(Properties config) {
        String url = config.getProperty("bridge-url", "").replaceFirst("/+$", "");
        URI bridge;
        try {
            bridge = URI.create(url);
        } catch (IllegalArgumentException error) {
            throw new IllegalArgumentException("Invalid bridge URL");
        }
        String host = bridge.getHost();
        boolean loopback = "localhost".equalsIgnoreCase(host) || "127.0.0.1".equals(host) || "[::1]".equals(host);
        if (host == null || bridge.getUserInfo() != null || bridge.getQuery() != null || bridge.getFragment() != null
            || !("https".equalsIgnoreCase(bridge.getScheme()) || loopback && "http".equalsIgnoreCase(bridge.getScheme()))) {
            throw new IllegalArgumentException("Use HTTPS or loopback HTTP for the bridge URL");
        }
        String destination = config.getProperty("destination", "");
        if (!destination.matches("[a-z][a-z0-9_-]{0,63}")) throw new IllegalArgumentException("Invalid chat destination");
        String env = config.getProperty("token-env", "MC_CHAT_TOKEN");
        String token = System.getenv(env);
        if (token == null || !token.matches("[A-Za-z0-9._~+/-]{32,}=*")) {
            throw new IllegalArgumentException("Missing or invalid chat token environment variable");
        }
        authorization = "Bearer " + token;
        servers = Arrays.stream(config.getProperty("servers", "").split(","))
            .map(String::trim).filter(name -> !name.isEmpty()).collect(Collectors.toUnmodifiableSet());
        chatURL = URI.create(url + "/v1/chat/" + destination + "/");
    }

    private boolean selected(Player player) {
        return player.getCurrentServer()
            .map(server -> servers.isEmpty() || servers.contains(server.getServerInfo().getName())).orElse(false);
    }

    private HttpRequest.Builder request(String resource, Object body) {
        return HttpRequest.newBuilder(chatURL.resolve(resource)).timeout(Duration.ofSeconds(3))
            .header("Authorization", authorization).header("Content-Type", "application/json")
            .POST(HttpRequest.BodyPublishers.ofString(gson.toJson(body)));
    }

    private void poll() {
        if (!polling.compareAndSet(false, true)) return;
        try {
            List<String> names = proxy.getAllPlayers().stream().filter(this::selected)
                .map(Player::getUsername).filter(name -> name.matches("[A-Za-z0-9_]{1,16}")).limit(350).toList();
            http.sendAsync(request("deliveries", Map.of("players", names)).build(), HttpResponse.BodyHandlers.ofString())
                .thenAccept(this::deliver)
                .whenComplete((result, error) -> {
                    polling.set(false);
                    if (error != null) reportPollFailure();
                });
        } catch (RuntimeException error) {
            polling.set(false);
            reportPollFailure();
        }
    }

    private void reportPollFailure() {
        if (pollFailure.compareAndSet(false, true)) logger.warn("Vicar chat is unavailable");
    }

    private void deliver(HttpResponse<String> response) {
        if (response.statusCode() != 200) {
            reportPollFailure();
            return;
        }
        var envelope = gson.fromJson(response.body(), DeliveriesResponse.class);
        if (envelope == null || !envelope.success || envelope.data == null || envelope.data.messages == null) {
            reportPollFailure();
            return;
        }
        if (pollFailure.getAndSet(false)) logger.info("Vicar chat is available");
        Collection<Player> players = proxy.getAllPlayers();
        for (var message : envelope.data.messages) {
            if (message.target == null) {
                Component text = Component.text("[QQ] " + message.sender + "：" + message.text);
                players.stream().filter(this::selected).forEach(player -> player.sendMessage(text));
            } else {
                proxy.getPlayer(message.target).filter(this::selected).ifPresent(player ->
                    player.sendMessage(Component.text("[QQ 悄悄话] " + message.sender + "：" + message.text)));
            }
        }
    }

    private record DeliveriesResponse(boolean success, Deliveries data) {}
    private record Deliveries(List<Delivery> messages) {}
    private record Delivery(String sender, String target, String text) {}

    private final class RelayCommand implements SimpleCommand {
        @Override
        public void execute(Invocation invocation) {
            if (!(invocation.source() instanceof Player player)) return;
            String[] args = invocation.arguments();
            if (args.length < 2 || !"qq".equalsIgnoreCase(args[0])) {
                player.sendMessage(Component.text("用法：/vicar qq 内容（最多 200 字）"));
                return;
            }
            if (!selected(player)) {
                player.sendMessage(Component.text("当前 Minecraft 服务器未开启 QQ 互喊。"));
                return;
            }
            String text = String.join(" ", Arrays.copyOfRange(args, 1, args.length)).strip();
            if (text.isEmpty() || text.codePointCount(0, text.length()) > 200) {
                player.sendMessage(Component.text("请输入 1–200 字的消息。"));
                return;
            }
            if (!submissions.tryAcquire()) {
                player.sendMessage(Component.text("发送队列繁忙，请稍后再试。"));
                return;
            }
            try {
                HttpRequest submission = request("messages", Map.of("player", player.getUsername(), "text", text))
                    .header("Idempotency-Key", UUID.randomUUID().toString()).build();
                http.sendAsync(submission, HttpResponse.BodyHandlers.discarding()).whenComplete((response, error) -> {
                    submissions.release();
                    String feedback = error != null ? "暂时无法连接 Vicar。" : switch (response.statusCode()) {
                        case 200, 202 -> "已排队发送到 QQ 群。";
                        case 400 -> "消息包含不支持的内容。";
                        case 429 -> "QQ 群转发次数已达上限，请稍后再试。";
                        default -> "QQ 群互喊暂不可用。";
                    };
                    player.sendMessage(Component.text(feedback));
                });
            } catch (RuntimeException error) {
                submissions.release();
                player.sendMessage(Component.text("暂时无法连接 Vicar。"));
            }
        }
    }
}
