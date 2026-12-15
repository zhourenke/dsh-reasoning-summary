# Reasoning Summary

[简体中文](https://github.com/zhourenke/dsh-reasoning-summary/blob/main/README.md) · [MIT](https://github.com/zhourenke/dsh-reasoning-summary/blob/main/LICENSE)

This DeepSeek Harness (DSH) plugin asks the model to record **what it found and what it wants to check** before calling a tool. The next step gets the purpose of the call alongside its results, even if you switch models.

The plugin uses the model’s own text, not its hidden reasoning. Summaries require no separate model call, but the instructions and summaries use tokens. If the model produces only reasoning, with no tool call or answer, the plugin may ask it to continue up to three times per turn. These extra requests may cost more.

## Install and choose models

Tested with v0.3.0-rc.2 (December 2026).

**Web:** Open **Plugins → Add plugin**, paste the following URL in **Package name or address**, and select **Install**. Check the source, confirm the installation, then select **Enable now**.

```text
https://github.com/zhourenke/dsh-reasoning-summary
```

**CLI alternative:** With the DSH CLI and pnpm installed, run this for the `web` profile:

```sh
dsh plugin --profile web add "github:zhourenke/dsh-reasoning-summary"
```

**No models are selected by default.** After installation, choose models in the Web UI:

1. Open **Plugins → Reasoning Summary** and make sure it’s on. Under **Components**, click **Reasoning Summary** once its status is **Running**.
2. Under **Trigger models**, use the `provider/model` line to find the provider and model your session uses. Check the box and click **Save**. Select the same model separately for each provider.

Changes take effect on the next step without switching models. **Your selection only controls which models write new summaries.** Existing summaries remain in the session history, which later models can receive even if they’re unselected or belong to another provider.

## Verify that it works

In a project with a `README.md` at the root, start a new session with a selected model and ask:

> Use a tool to list the files in the project root. Wait for the list, then use a tool to read the project overview file. Tell me what the project does. Don’t modify any files.

Listing the files warms up the plugin and produces no summary. After the file is read, expand the **Context injection · reasoning-summary** entries in the chat. One contains instructions added once per session. The other is the action summary, for example:

```text
[Action summary]
Found README.md in the project root. I’ll read it to see what the project does.
```

Parallel tool calls in one step share a summary. It describes the plan, so **check the tool results to see what succeeded**. The plugin hides other progress text from that step. Final answers without tool calls are unchanged but may appear only when the response is complete.

## Troubleshooting

- **No summary:** Verify the session’s `provider/model` and check that the calls ran in separate steps. Complete one tool step to warm up after starting a session, restarting DSH, switching providers or models, or going 30 minutes without a tool call. Text-only replies and interrupted steps don’t count.
- **`[Action summary: missing]` or `[Action summary: partial]`:** `missing` means the model gave no usable summary. `partial` means it was incomplete. If this keeps happening, try a model that supports text and tool calls in the same response.
- **Repeated summaries without tool calls:** The plugin shows the original text and prompts the model with `[No tool call received]`. Stop the response if it keeps repeating. Summary processing resumes after a normal tool step completes.
- **Model catalog failed to load:** Click **Retry**. Saved selections are kept. Uncheck obsolete entries under **Saved but currently unavailable** and save.

## Disable or uninstall

To stop summaries for one model, uncheck it and save. To pause the plugin without losing your selections, switch off **Reasoning Summary** in **Plugins**. Disabling or uninstalling leaves existing instructions and summaries in the history. Start a new session to leave them behind.

Choose **Uninstall** on the plugin’s detail page and confirm, or remove it from the `web` profile with:

```sh
dsh plugin --profile web remove @zhourenke/dsh-reasoning-summary
```
