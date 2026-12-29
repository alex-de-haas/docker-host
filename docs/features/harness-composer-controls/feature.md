---
created: 2026-11-03
updated: 2026-12-29
summary: Responsive composer controls with a durable message stack, transcript suggestions, shared agent settings and capability-aware dictation.
---

# Compact Harness Composer Controls

> This document covers the [retired implementation](../../root.md#harness-and-provider-history).

The shared chat, workspace and embedded composer has one action row: Add, Agent settings,
Provider limits when applicable, Context usage, Dictation and Send. While the agent is
running, Send adds another message to the queue and a separate Stop button controls the current
response. The supported
minimum chat-pane width is 360 CSS px. The context ring and percentage remain visible. Independent
pane scrolling and retained drafts follow [Harness Development](../harness-development-ui/feature.md).

Context and provider limits share a compact ring shape with distinct center icons: stacked pages
for used context, an hourglass for remaining account allowance. Both percentages stay visible at
narrow widths; the `used` and `left` suffixes appear from a 640 CSS px composer width. Context is
neutral and limits blue until their respective warning thresholds. Unknown limits use a dashed
ring and `?`; their popover retains detailed observations and Refresh.
Both percentage labels use the same monospace font, size and regular weight, including inside the composer action row.
Below 640 CSS px the action row uses 24 px icon controls, a 32 px Send button and
20 px rings. Recording controls include the signal meter, elapsed/limit display, Stop and Cancel.

## Agent Settings

One Brain icon button opens an upward popover containing profile, provider connection,
model and reasoning effort fields. The button displays the model and effort for the current or staged selection when its composer
container is at least 640 CSS px wide, truncates long labels, and otherwise shows only the icon.
Its accessible name and tooltip retain the full selection at every width. Container queries use
the actual composer width, including when navigation, workspace details or an embedded host reduce
available space inside a wide browser window.

Before the first message, profile/provider selection follows the existing
[profile rules](../agent-profiles/feature.md) and
[connection rules](../ai-gateway-providers/feature.md#chats-and-capabilities). After start, profile
and exact provider/account are read-only while the chat has outstanding work. In a settled
ordinary chat the owner can stage another executor in these fields. The composer identifies
the target and whether Send will include the previous final reply. Send waits for validation of the staged model and effort
even when the panel is closed. A selected
profile also fixes its provider before start. Accepted tasks retain immutable selection controls.
The panel remains readable while editing is unavailable. Choosing a different provider keeps the
common panel open and replaces the model catalog for that binding.
In a started chat, **Change session context…** opens the current connections for that provider.
The dialog uses the same provider, model and effort fields. The owner can inspect models, resume
a verified native context after reinstallation, or review and explicitly confirm a new context.
The confirmation shows the reviewed model and effort. Earlier messages remain visible. Cancel preserves the
selection and draft. When a connection is unavailable, the dialog offers refresh and account
setup guidance. A managed task directs the owner to start a new attempt.
[Recovery after provider reinstallation](../provider-reinstallation-recovery/feature.md)

Model and effort choices use bounded scrolling lists. The effort list offers Default effort and
the selected model's advertised choices in catalog order, including On and Off when available.
Default effort delegates the decision to the provider. A model without effort controls shows an
explanation. Saved selections stay readable while a catalog loads. An unavailable saved value
remains visible so the owner can review it.

**Refresh models** reads the provider catalog for the selected connection in Agent settings and
the profile editor. Providers may briefly cache the catalog. An unsuccessful read offers
**Retry models**. Refreshing preserves the chat selection and unsaved profile fields.

Changing the model or provider retains an explicit effort when the destination model advertises
the same effort ID. Otherwise the setting returns to Default effort and the UI explains the
change. A newly selected saved profile supplies its own model and effort. Before the first message,
changing a direct provider applies the new connection and compatible settings in the same revision.
If the catalog cannot be checked, the previous settings remain confirmed.

Saving preserves the session's revision checks and blocks Send until persistence settles.
Confirmed values remain authoritative after failure. Settings controllers remain mounted while
the panel is closed, so closing it does not discard a pending result or prevent default adoption
and provider recovery. Credential changes and legacy original-account confirmation retain their
existing rules. Errors and recovery notices remain visible beneath the row when the panel is
closed. Opening it exposes their detailed controls and retry actions.

## Remembered Manual Choices

The browser remembers the last successfully saved manual provider choice and the model and reasoning
effort for each provider connection. Preferences belong to the current
Harness origin and authenticated user. They contain no profile selection, conversation identifier
or credentials. Merely opening a chat, receiving its updates or reading a profile does not change
them. Automatic provider-default adoption does not overwrite the last manual provider choice.
A deliberate model override on a profiled chat is a manual choice and can be remembered
for later chats without a profile.

New ordinary, workspace and building chats send these optional browser defaults with their creation
request. New feedback-chat review displays the remembered model and reasoning effort before Send.
The server resolves a selected/default profile or explicit provider first. An unprofiled chat with
no explicit provider can then use the current owner's remembered opaque connection ID, verified
against fresh discovery and its exact installation/account revision, before the ordinary server
default. Stale, unavailable or foreign-owner hints are ignored. The server then validates an
applicable remembered model/effort against that provider's current catalog. A selected/default
profile wins over browser hints; explicit creation settings win over remembered values. Unsupported pairs and unavailable catalogs
leave the usual defaults available. Admitted task settings stay fixed.

Creation stores the resulting settings atomically. A repeated creation request returns its original
chat even when browser defaults change. Opening an existing chat never replaces its settings with
browser preferences. Defaults carry their authenticated owner so an account switch between loading
preferences and creating a chat cannot apply another user's settings. Browser storage failure,
corrupt/oversized records and missing identity leave normal chat creation available. Preferences
survive reloads in that browser; browser storage clearing removes them and they do not synchronize
between browsers or origins.

## Message Stack And Draft Recovery

The message stack sits immediately above the composer and shows accepted server queue entries.
Earlier browser outbox records retain explicit recovery controls below accepted entries.
While Send is saving a message to the queue, the composer keeps its text and attachments visible,
locks editing and shows Adding to queue. A confirmation clears the submitted draft in that
conversation. A failure unlocks the composer with the draft intact and shows its cause beside the
input. After a reload, the retained submission is available to send again explicitly. When server
acceptance is uncertain, repeat submission uses the original request identity to avoid a duplicate.
After an edit to an uncertain message, Send original message explicitly retries the original submission.
The edited text and retained attachments remain in the composer for a separate submission.
The queue [submission contract](../harness-message-queue/feature.md#composer-and-queue-rows)
describes the browser persistence and server receipts.

The server dispatches queued messages in order after the active agent turn. Queue entries use
single-line previews, a left drag handle with keyboard support, hover and focus actions, and
compact attachment counts. The queue can be paused. Sending entries lose edit and delete controls.
Browser submission records are scoped to the Harness origin, installation, owner and conversation.

Editing first retains the current draft and attachments, reserves the queued entry, then restores
that message in the composer. The edit buffer is separate from ordinary draft synchronization.
Save or Cancel restores the stashed draft after confirmation; uncertain operations retain their
original Retry identity. Each document has its own editor identity, and a reload or another view
uses Recover edit explicitly. Stored edit text and file bytes support recovery without silently
overwriting a newer draft. Browser buffers are stored per queued entry and reservation, so editing
a different row in another tab preserves both rows' pending files and stashed drafts across reloads.
Legacy browser edit storage migrates with its bytes intact. Submission or an edit-destination change
also invalidates dictation results belonging to the previous composer destination.

When another tab has a newer ordinary draft, finishing an edit keeps it in the composer and
retains the earlier stashed draft under Saved drafts. Restore preserves the current draft before
replacing it. A live reservation takeover also preserves the displaced editor's local buffer;
the old view cannot continue saving against the transferred reservation.

## Suggestions In The Transcript

Suggestions appear as separate cards in the conversation history. Each card retains its literal
text and selected-for-draft, dismissed or superseded state. Suggestions have no time limit.
Use suggestion inserts into
an empty ordinary draft, and Dismiss records that choice. Selection never sends a message by
itself. A populated draft or active queue edit disables insertion and explains how to preserve
the current work. An actionable suggestion replaces the empty input's placeholder in muted text;
typing hides the hint. Tab accepts it into the editable draft and Escape dismisses it. The ordinary
placeholder returns when no suggestion is actionable. See [Prompt suggestions](../assistant-prompt-suggestions/feature.md).

## Prompt Templates

Personal [prompt templates](../harness-prompt-templates/feature.md) are available through
**+ → Prompt template** and `!` shortcuts such as `!pr`. Selecting one inserts literal text
at the caret or replaces the shortcut/selection while preserving the surrounding draft,
attachments and untouched app mentions. Insertion participates in undo/redo and leaves the text
editable before Send. The shortcut picker consumes Enter while open; app mentions and transcript
suggestions keep their existing controls outside it.

## Dictation

The microphone button starts dictation immediately. Recording uses three compact inline icons:
a five-bar microphone signal indicator, Stop and transcribe, and Cancel to discard the recording. Starting
and transcription show a spinner and retain cancellation. Recording status is announced to assistive
technology, and a compact elapsed/maximum timer remains visible during recording. The microphone uses the signed-in user's Dictation choice from
**Settings → Speech**, shared with the feedback form. A missing or unavailable choice links to
settings. Permission guidance,
errors, microphone release, conversation changes and late-result suppression retain their existing
behavior.

Chat capture waits for ready WAV capabilities from the selected provider and uses the smallest
of its advertised duration, byte allowance and the 600-second Harness cap. An older two-minute
provider retains its lower limit. Recording stops shortly before the effective maximum, and WAV
conversion/upload enforce the same bound. Unavailable or invalid capabilities disable capture
with an explanation. The separate feedback recorder retains its shorter limit. See
[Longer chat recordings](../long-speech-recordings/feature.md).

The meter analyses the existing microphone stream locally using Web Audio. Bar height follows the
measured signal; a lightweight voice-activity estimate highlights likely speech using speech-band
energy, an adaptive noise floor and hysteresis. It is an estimate, not a guarantee of speech
recognition. It changes only the indicator, never trims or gates the recorded audio. No audio is
uploaded for metering and there is no second microphone request. The silent analysis graph is
released on stop, cancellation, submission and conversation/edit-destination changes. Metering failure leaves
recording available.

## Testing Expectations

- Preserve provider default adoption, legacy account confirmation, credential revision recovery,
  profile/task locks and concurrent configuration revision ordering.
- Open the context dialog from a failed chat, preview candidate-specific models, cancel a fresh
  start and preserve the draft. Test verified resume, a lost confirmation response, replay of the
  exact reviewed request and a visible context boundary with earlier unanswered decisions.
- Verify the keyboard and pointer in the same effort picker, explicit Default, binary thinking,
  single-level and unsupported catalogs, unavailable values, retries and save failure.
- Refresh a loaded catalog in a chat and a profile. Check new choices, retained model and effort,
  unchanged profile edits, and a delayed response after switching connections.
- Change between models and providers with shared and different effort IDs. Check the confirmed
  and staged button labels, fallback notice, exact sent settings, and staged validation when the
  settings panel closes. Refresh connections in the context dialog and confirm the reviewed effort.
- Verify remembered model and effort pairs across new-chat entry points, per-user and per-provider
  isolation, profile/explicit-setting precedence, account-switch races, immutable creation replay,
  unavailable catalogs, corrupt/blocked storage and no writes from mounted profiles or failed saves.
- Close settings during persistence: retain the Send interlock, confirmed result/error and draft.
- While the agent runs, verify Send queues the next message and the Stop action remains available.
  Hold a submission open to check the composer lock and visible text and attachments. Inject an
  upload or queue failure and check that the draft remains editable with an inline explanation.
- Verify explicit repeat submission after reload, exact request replay after lost replies,
  actor and installation isolation, and storage failures. Switch conversations during submission
  and check that confirmation only clears the submitted draft. Preserve newer drafts, including
  intentional replacements with identical text.
- Preserve earlier browser records and their file blobs during recovery. Multiple HTTP attempts
  sharing an exact server request retain uncertain admission evidence until it can be resolved.
- Edit queued text/files with an existing draft, then Save/Cancel/reload/recover. Preserve stashed
  and edited bytes for different entries in separate views, migrate the legacy browser format,
  reject stale reservation writes and reconcile uncertain operations before cleanup.
- Verify transcript suggestion history and recorded choices, empty-draft insertion, disabled
  insertion during edits, Tab/Escape behavior and no automatic send or composer overlay.
- Check the real action row at 360, 390, 480 and 640 CSS px, including wide viewports with narrow
  panes, light/dark themes, long model names, unknown and over-limit context usage. All supported
  actions remain visible without wrapping, overlap or horizontal toolbar scrolling.
- Check popover collision handling, focus return and nested model/provider menus in standalone and
  Shell-embedded Harness through normal Core login in a managed sandbox.
- Verify independent speech settings, microphone release, cancellation and late transcript
  suppression through the compact entry point, elapsed/limit feedback, a 600-second fixture and
  lower provider duration/byte limits. Use controlled provider/model/usage fixtures when
  browser checks do not require real inference or credentials.
