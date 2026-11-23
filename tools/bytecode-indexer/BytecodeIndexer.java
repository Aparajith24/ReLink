import org.objectweb.asm.AnnotationVisitor;
import org.objectweb.asm.ClassReader;
import org.objectweb.asm.ClassVisitor;
import org.objectweb.asm.FieldVisitor;
import org.objectweb.asm.MethodVisitor;
import org.objectweb.asm.Opcodes;

import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.jar.JarEntry;
import java.util.jar.JarFile;
import java.util.stream.Stream;

/**
 * Bytecode indexer: emits a JSON index of every class in the given directories/JARs,
 * including class/method/field annotations (with element values) and invoke/field-access
 * instruction references.
 * No build step required — launched as a single-file source program:
 *   java -cp asm.jar BytecodeIndexer.java --out index.json <dir|jar>...
 */
public class BytecodeIndexer {

    static final int ASM_API = Opcodes.ASM9;

    record AnnotationInfo(String desc, Map<String, String> values) {}
    record FieldInfo(String name, String desc, List<AnnotationInfo> annotations) {}
    record InvokeRef(String opcode, String owner, String name, String desc) {}
    record FieldRef(String opcode, String owner, String name, String desc) {}
    record MethodInfo(String name, String desc, boolean isStatic, String visibility,
                      List<AnnotationInfo> annotations, List<InvokeRef> calls, List<FieldRef> fieldAccess) {}
    record ClassInfo(String name, String superName, List<String> interfaces,
                     List<AnnotationInfo> annotations, List<FieldInfo> fields, List<MethodInfo> methods) {}

    public static void main(String[] args) throws Exception {
        String outPath = null;
        List<String> inputs = new ArrayList<>();
        for (int i = 0; i < args.length; i++) {
            if (args[i].equals("--out")) {
                outPath = args[++i];
            } else {
                inputs.add(args[i]);
            }
        }
        if (inputs.isEmpty()) {
            System.err.println("usage: BytecodeIndexer [--out file] <dir|jar>...");
            System.exit(2);
        }

        List<ClassInfo> classes = new ArrayList<>();
        for (String input : inputs) {
            Path p = Path.of(input);
            if (Files.isDirectory(p)) {
                try (Stream<Path> walk = Files.walk(p)) {
                    for (Path cf : walk.filter(f -> f.toString().endsWith(".class")).toList()) {
                        ClassInfo ci = index(Files.readAllBytes(cf));
                        if (ci != null) classes.add(ci);
                    }
                }
            } else if (input.endsWith(".jar")) {
                try (JarFile jar = new JarFile(p.toFile())) {
                    var entries = jar.entries();
                    while (entries.hasMoreElements()) {
                        JarEntry entry = entries.nextElement();
                        if (entry.getName().endsWith(".class")) {
                            try (InputStream is = jar.getInputStream(entry)) {
                                ClassInfo ci = index(is.readAllBytes());
                                if (ci != null) classes.add(ci);
                            }
                        }
                    }
                }
            }
        }

        String json = toJson(classes);
        if (outPath != null) {
            Files.writeString(Path.of(outPath), json);
            System.err.println("indexed " + classes.size() + " classes -> " + outPath);
        } else {
            System.out.println(json);
        }
    }

    /** Collects annotation element values; arrays/enums are flattened to "|"-joined strings. */
    static class AnnotationCollector extends AnnotationVisitor {
        final List<AnnotationInfo> sink;
        final String desc;
        final Map<String, String> values = new LinkedHashMap<>();

        AnnotationCollector(List<AnnotationInfo> sink, String desc) {
            super(ASM_API);
            this.sink = sink;
            this.desc = desc;
        }

        private static String key(String name) {
            return name == null ? "value" : name;
        }

        @Override
        public void visit(String name, Object value) {
            values.put(key(name), String.valueOf(value));
        }

        @Override
        public void visitEnum(String name, String desc, String value) {
            values.put(key(name), value);
        }

        @Override
        public AnnotationVisitor visitArray(String name) {
            List<String> items = new ArrayList<>();
            return new AnnotationVisitor(ASM_API) {
                @Override
                public void visit(String n, Object v) {
                    items.add(String.valueOf(v));
                }

                @Override
                public void visitEnum(String n, String d, String v) {
                    items.add(v);
                }

                @Override
                public void visitEnd() {
                    values.put(key(name), String.join("|", items));
                }
            };
        }

        @Override
        public AnnotationVisitor visitAnnotation(String name, String nestedDesc) {
            values.put(key(name), nestedDesc);
            return null;
        }

        @Override
        public void visitEnd() {
            sink.add(new AnnotationInfo(desc, new LinkedHashMap<>(values)));
        }
    }

    static ClassInfo index(byte[] bytes) {
        try {
            ClassReader cr = new ClassReader(bytes);
            String className = cr.getClassName();
            if (className.equals("module-info")) return null;

            List<AnnotationInfo> annotations = new ArrayList<>();
            List<FieldInfo> fields = new ArrayList<>();
            List<MethodInfo> methods = new ArrayList<>();

            cr.accept(new ClassVisitor(ASM_API) {
                @Override
                public AnnotationVisitor visitAnnotation(String descriptor, boolean visible) {
                    return new AnnotationCollector(annotations, descriptor);
                }

                @Override
                public FieldVisitor visitField(int access, String name, String descriptor, String signature, Object value) {
                    List<AnnotationInfo> fAnns = new ArrayList<>();
                    fields.add(new FieldInfo(name, descriptor, fAnns));
                    return new FieldVisitor(ASM_API) {
                        @Override
                        public AnnotationVisitor visitAnnotation(String d, boolean visible) {
                            return new AnnotationCollector(fAnns, d);
                        }
                    };
                }

                @Override
                public MethodVisitor visitMethod(int access, String name, String descriptor, String signature, String[] exceptions) {
                    List<AnnotationInfo> mAnns = new ArrayList<>();
                    List<InvokeRef> calls = new ArrayList<>();
                    List<FieldRef> fieldAccess = new ArrayList<>();
                    boolean isStatic = (access & Opcodes.ACC_STATIC) != 0;
                    String vis = (access & Opcodes.ACC_PUBLIC) != 0 ? "public"
                            : (access & Opcodes.ACC_PRIVATE) != 0 ? "private"
                            : (access & Opcodes.ACC_PROTECTED) != 0 ? "protected" : "package";
                    methods.add(new MethodInfo(name, descriptor, isStatic, vis, mAnns, calls, fieldAccess));
                    return new MethodVisitor(ASM_API) {
                        @Override
                        public AnnotationVisitor visitAnnotation(String d, boolean visible) {
                            return new AnnotationCollector(mAnns, d);
                        }

                        @Override
                        public void visitMethodInsn(int opcode, String owner, String n, String d, boolean isInterface) {
                            calls.add(new InvokeRef(opcodeName(opcode), owner, n, d));
                        }

                        @Override
                        public void visitFieldInsn(int opcode, String owner, String n, String d) {
                            fieldAccess.add(new FieldRef(opcodeName(opcode), owner, n, d));
                        }
                    };
                }
            }, ClassReader.SKIP_FRAMES | ClassReader.SKIP_DEBUG);

            return new ClassInfo(className, cr.getSuperName(), List.of(cr.getInterfaces()), annotations, fields, methods);
        } catch (Throwable t) {
            return null;
        }
    }

    static String opcodeName(int opcode) {
        return switch (opcode) {
            case Opcodes.INVOKEVIRTUAL -> "INVOKEVIRTUAL";
            case Opcodes.INVOKESPECIAL -> "INVOKESPECIAL";
            case Opcodes.INVOKESTATIC -> "INVOKESTATIC";
            case Opcodes.INVOKEINTERFACE -> "INVOKEINTERFACE";
            case Opcodes.GETFIELD -> "GETFIELD";
            case Opcodes.PUTFIELD -> "PUTFIELD";
            case Opcodes.GETSTATIC -> "GETSTATIC";
            case Opcodes.PUTSTATIC -> "PUTSTATIC";
            default -> "OP" + opcode;
        };
    }

    static String esc(String s) {
        if (s == null) return "null";
        StringBuilder sb = new StringBuilder("\"");
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"' -> sb.append("\\\"");
                case '\\' -> sb.append("\\\\");
                case '\n' -> sb.append("\\n");
                case '\r' -> sb.append("\\r");
                case '\t' -> sb.append("\\t");
                default -> {
                    if (c < 0x20) sb.append(String.format("\\u%04x", (int) c));
                    else sb.append(c);
                }
            }
        }
        return sb.append("\"").toString();
    }

    static String strList(List<String> items) {
        StringBuilder sb = new StringBuilder("[");
        for (int i = 0; i < items.size(); i++) {
            if (i > 0) sb.append(",");
            sb.append(esc(items.get(i)));
        }
        return sb.append("]").toString();
    }

    static String annList(List<AnnotationInfo> items) {
        StringBuilder sb = new StringBuilder("[");
        for (int i = 0; i < items.size(); i++) {
            AnnotationInfo a = items.get(i);
            if (i > 0) sb.append(",");
            sb.append("{\"desc\":").append(esc(a.desc())).append(",\"values\":{");
            int k = 0;
            for (Map.Entry<String, String> e : a.values().entrySet()) {
                if (k++ > 0) sb.append(",");
                sb.append(esc(e.getKey())).append(":").append(esc(e.getValue()));
            }
            sb.append("}}");
        }
        return sb.append("]").toString();
    }

    static String invokeList(List<InvokeRef> items) {
        StringBuilder sb = new StringBuilder("[");
        for (int i = 0; i < items.size(); i++) {
            InvokeRef r = items.get(i);
            if (i > 0) sb.append(",");
            sb.append("{\"opcode\":").append(esc(r.opcode()))
              .append(",\"owner\":").append(esc(r.owner()))
              .append(",\"name\":").append(esc(r.name()))
              .append(",\"desc\":").append(esc(r.desc()))
              .append("}");
        }
        return sb.append("]").toString();
    }

    static String fieldRefList(List<FieldRef> items) {
        StringBuilder sb = new StringBuilder("[");
        for (int i = 0; i < items.size(); i++) {
            FieldRef r = items.get(i);
            if (i > 0) sb.append(",");
            sb.append("{\"opcode\":").append(esc(r.opcode()))
              .append(",\"owner\":").append(esc(r.owner()))
              .append(",\"name\":").append(esc(r.name()))
              .append(",\"desc\":").append(esc(r.desc()))
              .append("}");
        }
        return sb.append("]").toString();
    }

    static String toJson(List<ClassInfo> classes) {
        StringBuilder sb = new StringBuilder();
        sb.append("{\"classes\":[");
        for (int i = 0; i < classes.size(); i++) {
            ClassInfo c = classes.get(i);
            if (i > 0) sb.append(",");
            sb.append("{\"name\":").append(esc(c.name()))
              .append(",\"superName\":").append(esc(c.superName()))
              .append(",\"interfaces\":").append(strList(c.interfaces()))
              .append(",\"annotations\":").append(annList(c.annotations()))
              .append(",\"fields\":[");
            for (int j = 0; j < c.fields().size(); j++) {
                FieldInfo f = c.fields().get(j);
                if (j > 0) sb.append(",");
                sb.append("{\"name\":").append(esc(f.name()))
                  .append(",\"desc\":").append(esc(f.desc()))
                  .append(",\"annotations\":").append(annList(f.annotations()))
                  .append("}");
            }
            sb.append("],\"methods\":[");
            for (int j = 0; j < c.methods().size(); j++) {
                MethodInfo m = c.methods().get(j);
                if (j > 0) sb.append(",");
                sb.append("{\"name\":").append(esc(m.name()))
                  .append(",\"desc\":").append(esc(m.desc()))
                  .append(",\"isStatic\":").append(m.isStatic())
                  .append(",\"visibility\":").append(esc(m.visibility()))
                  .append(",\"annotations\":").append(annList(m.annotations()))
                  .append(",\"calls\":").append(invokeList(m.calls()))
                  .append(",\"fieldAccess\":").append(fieldRefList(m.fieldAccess()))
                  .append("}");
            }
            sb.append("]}");
        }
        sb.append("]}");
        return sb.toString();
    }
}
