## What you get

- A **Plan** card below a thread's last message. Its header shows progress (`N/M complete`) and the task currently in progress; the list keeps in-progress work first, then pending, then completed items.
- The card starts expanded when a new plan begins. Click the header to collapse or expand it; the choice is remembered for that plan.
- Completed tasks are struck through, and the active task shows its `activeForm` line while it runs.
- The card disappears as soon as no unfinished tasks remain, without a reload.
- Old `::todo-inline-plan{...}` markers from earlier transcripts are hidden.

## How it works

The plugin reads completed `todo` tool calls from the thread's event history and replays `create`, `update`, `delete`, and `clear` actions to rebuild the live plan. It watches thread events and refreshes the card as new calls arrive. The card is mounted after the timeline list, outside message bubbles, and only the active plan is shown.

The plugin runs locally. It makes no network requests, uses no external service or account, and sends no extra requests to the model. Existing tool-call rows in the transcript are left untouched.

## Requirements

BB 0.50 or newer with Plugin SDK 0.6.157 or newer. The thread must emit completed `todo` tool calls with `create`, `update`, `delete`, or `clear` actions, such as Pi's rpiv-todo.
