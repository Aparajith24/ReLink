package com.example.eval.child;

public class Greeter {
    private String prefix = "DEFAULT";

    public Greeter() {
    }

    public void setPrefix(String prefix) {
        this.prefix = prefix;
    }

    public String greet(String name) {
        return prefix + "-" + name;
    }
}
