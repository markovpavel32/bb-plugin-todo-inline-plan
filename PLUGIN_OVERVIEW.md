## Follow the current task

The plan opens below the latest message. Its header shows the current task and how many items are complete. Active work comes first, followed by pending tasks and crossed-out completed items.

Select the header to collapse the list. BB remembers that choice for the current plan. A new plan starts expanded. The card disappears when no unfinished tasks remain.

## When the card appears

The plugin rebuilds the plan from completed `todo` tool calls in this thread. A checklist typed into a message will not create a card. The screenshot uses a sample plan with four tasks.

Requires BB 0.50+, Plugin SDK 0.6.157+ and an agent that emits compatible `todo` calls such as Pi’s rpiv-todo. The plugin works locally without an external service.
