# Todo Inline Plan

Shows a thread's active to-do plan as a collapsible card at the end of the timeline, and removes it once every task is done.

![Todo Inline Plan card at the end of a thread](screenshots/plan-card.png)

## Install

```sh
bb plugin install git:https://github.com/markovpavel32/bb-plugin-todo-inline-plan.git
```

Requires BB 0.50 or newer with Plugin SDK 0.6.157 or newer. The thread must emit completed `todo` tool calls with `create`, `update`, `delete`, or `clear` actions, such as Pi's rpiv-todo.

## What it does

- Shows a **Plan** card below the thread's last message with progress (`N/M complete`) and the current task.
- Keeps in-progress work first, then pending, then completed items.
- Starts expanded for a new plan; click the header to collapse or expand it, and the choice is remembered for that plan.
- Updates live from thread events and disappears as soon as no unfinished tasks remain.
- Hides legacy `::todo-inline-plan{...}` markers from older transcripts.

The plugin runs locally with no network requests, external accounts, or extra model requests.

## Development

```sh
bun test
bun run typecheck
bun run build
```
