import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const TODO_DIRECTIVE_ID = "todo-inline-plan";
export const todoTag = (threadId: string) => `todos:${threadId}`;

const todoStatusSchema = z.enum(["pending", "in_progress", "completed"]);

export const rpcContract = defineRpcContract({
  getTodos: {
    input: z.object({ threadId: z.string().min(1) }).strict(),
    tags: ({ threadId }) => [todoTag(threadId)],
    output: z.object({
      /** Identifies one plan: it changes whenever a new plan starts. */
      planId: z.string().nullable(),
      items: z.array(
        z.object({
          id: z.string(),
          text: z.string(),
          activeForm: z.string().optional(),
          status: todoStatusSchema,
        }),
      ),
      /** The thread is gone: the client keeps its answer instead of asking again. */
      missing: z.literal(true).optional(),
    }),
  },
});
