package com.neernetra.disaster;

/** Application delivery decision, separate from forwarding and transport selection. */
final class MeshDestination {
    static boolean addressed(int type) {
        return type == 2 || (type >= 6 && type <= 11);
    }
    static String select(String outer, String inner, int type) {
        String a = outer.trim(), b = inner.trim();
        if (!a.isEmpty() && !b.isEmpty() && !a.equalsIgnoreCase(b)) return "";
        String target = a.isEmpty() ? b : a;
        if (target.equalsIgnoreCase("BROADCAST") && type != 2) return "";
        return target;
    }
    static boolean local(String target, String me) {
        return target.equalsIgnoreCase(me) || target.equalsIgnoreCase("GROUP_CALL")
            || target.equalsIgnoreCase("BROADCAST");
    }
}
