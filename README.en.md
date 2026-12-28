# Reasoning Summary

[简体中文](https://github.com/zhourenke/dsh-reasoning-summary/blob/main/README.md)

This DeepSeek Harness (DSH) plugin asks the model to summarize its findings and next action before calling a tool. The next step receives both the summary and the tool results, even if you switch models.

The model writes the summary in the same response. The plugin doesn’t extract it from hidden reasoning. Summaries use tokens but don’t require a separate request. If the model returns only reasoning, with no answer or tool call, the plugin may ask it to continue up to three times per turn. These extra requests may incur charges.

## Install and enable

In the DSH sidebar, open **Plugins → Add plugin**, enter `github:zhourenke/dsh-reasoning-summary`, click **Install**, then choose **Enable now** when prompted.

You can also install from a terminal with `dsh`, `pnpm`, and Git. The commands below use the `web` profile. If you use another profile, replace `web` with its name.

```sh
dsh plugin --profile web add "github:zhourenke/dsh-reasoning-summary"
```

Open **Plugins → Installed → Reasoning Summary**. Look for **Running** under **Components** to confirm that the plugin is active.

## Choose models

**No models are selected by default.** Under **Components**, click **Reasoning Summary**. Select your session’s model under **Trigger models** and click **Save**. Changes apply from the next step without switching models.

If several providers offer the same model, check the `provider/model` line below its name and select each one separately. Your selection only affects new summaries. An unselected model can still see earlier summaries in the session, even if you switch providers.

If some models fail to load, click **Retry**. Your selections are kept. Models no longer in the catalog appear under **Saved but currently unavailable** until you uncheck them and save.

If another window changed the settings, click **Reload settings** and select your models again before saving. This avoids overwriting the other window’s changes.

## Check action summaries

In a project with a `README.md` at the root, start a new session with a selected model and ask:

> Use a tool to list the files in the project root. Wait for the list, then use a tool to read the project overview file. Tell me what the project does. Don’t modify any files.

Listing the files is the warm-up step. If the model writes a summary before reading the file, expand **Context injection · reasoning-summary** in the chat after the tool returns. For example:

```text
[Action summary]
Found README.md in the project root. I’ll read it to see what the project does.
```

The summary describes a plan. Check the tool result to see whether the action succeeded. Instructions for writing summaries also appear under this heading once per session.

## Common questions

**Why are tools running without summaries?** First check that you selected the session’s `provider/model`. Then check how the model called the tools:

- **Only the warm-up step ran.** In the example above, listing the directory and reading the file in parallel counts as one step. Wait for the listing, then ask the model to read the file.
- **The model returned only tool calls.** If the model returns no reasoning or text, the plugin keeps the calls and results without adding a summary or a reminder. This can happen for several steps in a row.

The first complete step with a tool call serves as a warm-up in a new session, after a DSH restart, when you switch models or providers, or after 30 minutes without a tool call. Text-only replies and interrupted steps don’t count.

**Why do I sometimes see progress updates?** Tool calls in the same step share one summary. The plugin normally hides other progress text. If the model writes repeated summaries before calling a tool, the plugin shows the original text right away so you can interrupt. That text stays visible even if a tool runs later in the response.

Final answers without tool calls are unchanged but may not appear until the model finishes responding.

**Do I need to respond to these messages?** They’re for the model. You don’t need to repeat them.

- `[Action summary: missing]`: The model called a tool and returned reasoning or text, but no usable summary.
- `[Action summary: partial]`: The summary was incomplete. If you see either message often, check that the model supports text and tool calls in the same response.
- `[Continue after reasoning-only response]`: The model returned only reasoning. The plugin is asking it to answer or call a tool.
- `[No tool call received]`: The model wrote repeated summaries in a single response and finished without calling a tool. If it keeps repeating itself, you can stop it. The plugin resumes processing summaries after a normal tool step completes.

## Disable or uninstall

To stop summaries for a model, uncheck it under **Trigger models** and save. To pause the plugin and keep your selections, open **Plugins → Installed → Reasoning Summary** and turn it off. To remove it, click **Uninstall** or run:

```sh
dsh plugin --profile web remove "@zhourenke/dsh-reasoning-summary"
```

Disabling or uninstalling the plugin leaves existing instructions and summaries in the session history. Start a new session if you don’t want them to affect later answers.

## DSH compatibility

Tested with v0.4.0-rc.1 (December 2026).

## License

This version uses the [MIT + No Capture License (MITNC-1.1)](https://github.com/zhourenke/dsh-reasoning-summary/blob/main/LICENSE). This source-available license permits commercial use by non-excluded parties under its terms.

Commit [`808220833b18`](https://github.com/zhourenke/dsh-reasoning-summary/commit/808220833b1839cefddad9c6ea7ab158a61f4eb5) was the last version published under the [MIT](https://github.com/zhourenke/dsh-reasoning-summary/blob/808220833b1839cefddad9c6ea7ab158a61f4eb5/LICENSE) license. Existing MIT grants remain unchanged.
