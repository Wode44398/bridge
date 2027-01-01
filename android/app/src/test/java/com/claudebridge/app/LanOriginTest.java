package com.claudebridge.app;

public final class LanOriginTest {
    public static void main(String[] args) {
        for (String s : new String[] {"http://localhost", "http://127.0.0.1:8787", "http://[::1]:8787",
                "http://10.0.0.5", "http://192.168.1.8", "http://172.16.0.4", "http://172.31.255.254",
                "http://100.64.0.1", "http://100.127.255.254", "http://nas.local", "https://bridge.example"}) {
            if (!LanOrigin.allowed(s)) throw new AssertionError(s);
        }
        for (String s : new String[] {"", "http://bridge.example", "http://192.0.2.1", "http://172.32.0.1",
                "http://100.128.0.1", "http://100.63.0.1", "http://10.home.example", "http://10.0.0.256",
                "http://10.0.0.1:0", "http://10.0.0.1:65536", "https://user@bridge.example",
                "http://localhost/sub", "http://localhost?x", "http://localhost#x", "file:///example"}) {
            if (LanOrigin.allowed(s)) throw new AssertionError(s);
        }
    }
}
