package com.example.eval.parent;

import com.example.eval.child.Greeter;

public class InvoiceFormatter {
    public String format(String customer, int cents) {
        Greeter greeter = new Greeter();
        greeter.setPrefix("INV");
        return greeter.greet(customer) + ":" + cents;
    }
}
