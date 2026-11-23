# Synthetic dependency fixtures

Two small Maven artifacts used by the controlled-regression experiments:

- `child-lib:1.0` exposes `Greeter(String)`.
- `child-lib:2.0` removes that constructor in favour of `Greeter()` + `setPrefix(String)`.
- `parent-lib:1.0` is compiled against `child-lib:1.0` and calls `new Greeter("INV")` inside `InvoiceFormatter#format`.
- `parent-lib:1.1` is compiled against `child-lib:2.0`.

Forcing an application that depends on `parent-lib:1.0` to resolve `child-lib:2.0` keeps
`mvn test` green (the application only calls `parent-lib`) but throws
`java.lang.NoSuchMethodError` when the formatter runs.

Install them into the local repository with:

```bash
bash scripts/setup-fixtures.sh
```
