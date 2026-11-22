package com.example.invoicing;

import org.junit.jupiter.api.Test;
import java.util.Map;
import static org.junit.jupiter.api.Assertions.assertEquals;

/**
 * Typical existing unit test in the repository:
 * Covers the primary JSON invoice creation path, but does NOT cover the
 * /api/invoices/export-yaml flow that exercises transitive org.yaml:snakeyaml.
 * (Mirrors the 521-project Java study where 79% of transitive calls are uncovered by unit tests).
 */
public class InvoiceUnitTest {
    @Test
    void testCreateInvoiceJson() throws Exception {
        Map<String, Object> result = InvoiceServer.createInvoiceJson("{\"customer\":\"Globex\",\"amountCents\":12500}");
        assertEquals("INV-2026-001", result.get("invoiceId"));
        assertEquals("Globex", result.get("customer"));
        assertEquals(12500, result.get("amountCents"));
    }
}
