# TODO

- **mic segment names Claude Code as "PipeWire ALSA"** (noted 2026-11-20). When
  Claude Code's voice dictation records, `mic <apps>` shows `PipeWire ALSA`
  instead of `claude`, because it opens the mic through the ALSA→PipeWire
  plugin, which doesn't set `application.name`. Ideas, none checked yet:
  - fall back to the node's `application.process.binary` / `application.process.id`
    (→ `/proc/<pid>/comm` or the parent's) when the name is the generic
    `PipeWire ALSA` / `ALSA plug-in`
  - or a small alias table in the extension (binary `claude`/`node` → `claude`)
  - or set it at the source: `PIPEWIRE_PROPS='{ application.name = "claude" }'`
    in the env Claude Code starts with (check pipewire-alsa honours it)
