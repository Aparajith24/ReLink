package com.example.invoicing;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.dataformat.yaml.YAMLFactory;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;

import java.io.IOException;
import java.io.OutputStream;
import java.io.PrintWriter;
import java.io.StringWriter;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;

public class InvoiceServer {
    private static final ObjectMapper JSON_MAPPER = new ObjectMapper();

    public static Map<String, Object> createInvoiceJson(String jsonBody) throws IOException {
        JsonNode node = JSON_MAPPER.readTree(jsonBody);
        Map<String, Object> response = new LinkedHashMap<>();
        response.put("invoiceId", "INV-2026-001");
        response.put("customer", node.path("customer").asText("Acme Corp"));
        response.put("amountCents", node.path("amountCents").asInt(250000));
        response.put("status", "CREATED");
        return response;
    }

    public static String exportInvoiceAsYaml(String jsonBody) throws IOException {
        JsonNode node = JSON_MAPPER.readTree(jsonBody);
        Map<String, Object> invoiceData = new LinkedHashMap<>();
        invoiceData.put("invoiceId", "INV-2026-001");
        invoiceData.put("customer", node.path("customer").asText("Acme Corp"));
        invoiceData.put("amountCents", node.path("amountCents").asInt(250000));
        invoiceData.put("currency", "USD");

        ObjectMapper yamlMapper = new ObjectMapper(new YAMLFactory());
        String yamlString = yamlMapper.writeValueAsString(invoiceData);
        // Verify round-trip parse through YAMLParser (exercises SnakeYAML ParserImpl)
        JsonNode parsedBack = yamlMapper.readTree(yamlString);
        if (!parsedBack.has("invoiceId")) {
            throw new IllegalStateException("YAML round-trip validation failed");
        }
        return yamlString;
    }

    public static void main(String[] args) throws IOException {
        int port =
            args.length > 0
                ? Integer.parseInt(args[0])
                : Integer.parseInt(System.getenv().getOrDefault("PORT", "18080"));
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);

        server.createContext("/health", exchange -> {
            sendResponse(exchange, 200, "application/json", "{\"status\":\"UP\"}");
        });

        server.createContext("/api/invoices", exchange -> {
            try {
                String body = new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
                Map<String, Object> created = createInvoiceJson(body);
                sendResponse(exchange, 200, "application/json", JSON_MAPPER.writeValueAsString(created));
            } catch (Throwable t) {
                sendError(exchange, t);
            }
        });

        server.createContext("/api/invoices/export-yaml", exchange -> {
            try {
                String body = new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
                String yaml = exportInvoiceAsYaml(body);
                sendResponse(exchange, 200, "application/x-yaml", yaml);
            } catch (Throwable t) {
                sendError(exchange, t);
            }
        });

        server.start();
        System.out.println("READY_ON_PORT:" + port);
    }

    private static void sendResponse(HttpExchange exchange, int status, String contentType, String body) throws IOException {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", contentType);
        exchange.sendResponseHeaders(status, bytes.length);
        try (OutputStream os = exchange.getResponseBody()) {
            os.write(bytes);
        }
    }

    private static void sendError(HttpExchange exchange, Throwable t) throws IOException {
        StringWriter sw = new StringWriter();
        t.printStackTrace(new PrintWriter(sw));
        Map<String, Object> err = new LinkedHashMap<>();
        err.put("error", t.getClass().getName());
        err.put("message", t.getMessage());
        err.put("stackTrace", sw.toString().split("\n")[0] + " | " + (sw.toString().split("\n").length > 1 ? sw.toString().split("\n")[1].trim() : ""));
        sendResponse(exchange, 500, "application/json", JSON_MAPPER.writeValueAsString(err));
    }
}
