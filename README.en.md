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

If the model catalog fails to load, click **Retry**. Your selections are kept. Models no longer in the catalog appear under **Saved but currently unavailable** until you uncheck them and save.

## Check action summaries

In a project with a `README.md` at the root, start a new session with a selected model and ask:

> Use a tool to list the files in the project root. Wait for the list, then use a tool to read the project overview file. Tell me what the project does. Don’t modify any files.

Listing the files is the warm-up step and produces no summary. After the file is read, expand **Context injection · reasoning-summary** in the chat. Look for an entry starting with `[Action summary]`, for example:

```text
[Action summary]
Found README.md in the project root. I’ll read it to see what the project does.
```

The model wrote this summary before reading the file. Check the tool result to see whether the read succeeded. The instructions under the same heading are a separate prompt sent to the model once per session.

**Why didn’t two tool calls produce a summary?** If the model lists the directory and reads the file in parallel, both calls count as one warm-up step. Wait for the listing, then ask the model to read the file. If there’s still no summary, check that you selected the session’s `provider/model`.

The first complete step with a tool call serves as a warm-up in a new session, after a DSH restart, or when you switch models or providers. The plugin also needs to warm up again after 30 minutes without a tool call. Text-only replies and interrupted steps don’t count.

**Why can’t I see progress updates?** Tool calls in the same step share one summary. The plugin hides other progress text from that step. Final answers without tool calls are unchanged but may not appear until the model finishes responding.

**What do `missing` and `partial` mean?** `[Action summary: missing]` means the model didn’t provide a usable summary. `[Action summary: partial]` means the summary was incomplete. If this happens often, check that the model supports text and tool calls in the same response.

**What if the model keeps writing summaries without calling tools?** The plugin shows the original text and prompts the model with `[No tool call received]`. You can stop the response if it keeps repeating. Summary processing resumes after a normal tool step completes.

## Disable or uninstall

To stop summaries for a model, uncheck it under **Trigger models** and save. To pause the plugin and keep your selections, open **Plugins → Installed → Reasoning Summary** and turn it off. To remove it, click **Uninstall** or run:

```sh
dsh plugin --profile web remove "@zhourenke/dsh-reasoning-summary"
```

Disabling or uninstalling the plugin leaves existing instructions and summaries in the session history. Start a new session if you don’t want them to affect later answers.

## DSH compatibility

Tested with v0.3.0-rc.2 (December 2026).

[MIT License](https://github.com/zhourenke/dsh-reasoning-summary/blob/main/LICENSE)
