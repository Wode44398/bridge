package com.claudebridge.app;

import java.net.URI;
import java.util.Locale;

/** 与离线壳自动选线一致。只认服务器源，不允许地址里另带路径和身份。 */
final class LanOrigin {
    private LanOrigin() {}

    static boolean allowed(String value) {
        try {
            URI uri = URI.create(value);
            if (uri.getHost() == null || uri.getRawUserInfo() != null || uri.getRawQuery() != null
                    || uri.getRawFragment() != null || !uri.getRawPath().isEmpty()
                    || uri.getPort() == 0 || uri.getPort() > 65535 || uri.getRawAuthority().endsWith(":")) return false;
            if ("https".equalsIgnoreCase(uri.getScheme())) return true;
            if (!"http".equalsIgnoreCase(uri.getScheme())) return false;
            String host = uri.getHost().toLowerCase(Locale.ROOT);
            if (host.equals("localhost") || host.equals("[::1]") || host.endsWith(".local")) return true;
            String[] parts = host.split("\\.", -1);
            if (parts.length != 4) return false;
            for (String part : parts) {
                if (!part.matches("0|[1-9][0-9]{0,2}") || Integer.parseInt(part) > 255) return false;
            }
            int a = Integer.parseInt(parts[0]), b = Integer.parseInt(parts[1]);
            return a == 127 || a == 10 || (a == 192 && b == 168)
                    || (a == 172 && b >= 16 && b <= 31) || (a == 100 && b >= 64 && b <= 127);
        } catch (IllegalArgumentException e) {
            return false;
        }
    }
}
