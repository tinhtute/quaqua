# Worker cap for this project

The engine no longer reads a cap from this file: every worker cap lives in the config database,
where `projects.<slug>.max_workers` holds this project's cap (`limits.max_workers_per_project`
is what a project with no row inherits, and `limits.max_workers_ceiling` clamps both).

```toml
worker_cap = 8
```

That row does not exist yet, so `quaqua worker spawn` refuses here and prints the exact
`quaqua config set projects.<slug>.max_workers 8` line to run. Set it, then delete this file.
