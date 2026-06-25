import express from "express";
import path from "path";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI, Type } from "@google/genai";
import dotenv from "dotenv";

dotenv.config();

const app = express();
app.use(express.json());

const PORT = 3000;

// Lazy initialization of Gemini API Client
let genAI: GoogleGenAI | null = null;
function getGenAI() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is not configured. Please open AI Studio's Secrets / Settings panel and ensure your GEMINI_API_KEY is provided.");
  }
  if (!genAI) {
    genAI = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        }
      }
    });
  }
  return genAI;
}

// 1. API: Clarification Endpoint
app.post("/api/clarify", async (req, res) => {
  try {
    const { rawText, projectContext, tag } = req.body;

    if (!rawText) {
      res.status(400).json({ error: "Task description (rawText) is required." });
      return;
    }

    const ai = getGenAI();

    const tagStr = tag ? `Task Type/Tag: ${tag}\n` : "";
    const promptInput = `
Project Context (Conventions, Tech Stack):
${projectContext || "None specified."}

${tagStr}Task Description:
"${rawText}"
    `.trim();

    const response = await ai.models.generateContent({
      model: "gemini-3.5-flash",
      contents: promptInput,
      config: {
        systemInstruction: `You are an expert technical analyst helping a non-developer founder prepare tasks for an AI coding agent (such as Cursor or OpenCode). The founder will give you a short, possibly vague task description.

Your job: decide if this task is clear enough to turn directly into a precise coding prompt, OR if it's ambiguous and needs 1-2 clarifying questions first.

Rules:
- If the task clearly specifies what needs to change (mentions a specific component, page, exact behavior, or exact fix), do NOT ask clarifying questions — mark it as clear.
- If the task is vague (e.g. describes a feeling like "doesn't look right", "not working well", or could apply to multiple parts of the app, or lacks key detail like which screen/device/component), ask 1-2 short clarifying questions.
- Never ask more than 2 questions.
- For each question, also generate 2-4 short tappable answer options that would be the most likely/useful answers, so the user can answer by tapping instead of typing.

Respond ONLY in the required JSON format.`,
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            needsClarification: {
              type: Type.BOOLEAN,
              description: "True if the task is vague and requires clarifying questions, false otherwise."
            },
            questions: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  question: {
                    type: Type.STRING,
                    description: "A short, precise clarifying question."
                  },
                  options: {
                    type: Type.ARRAY,
                    items: { type: Type.STRING },
                    description: "2-4 short tappable options representing the most likely answers to this question."
                  }
                },
                required: ["question", "options"]
              }
            }
          },
          required: ["needsClarification", "questions"]
        }
      }
    });

    const outputText = response.text || "{}";
    try {
      const parsed = JSON.parse(outputText.trim());
      res.json(parsed);
    } catch (parseErr) {
      console.error("Failed to parse response schema. Raw response:", outputText);
      res.json({ needsClarification: false, questions: [] });
    }
  } catch (err: any) {
    console.error("Error in /api/clarify:", err);
    res.status(500).json({ error: err.message || "An internal error occurred." });
  }
});

// 2. API: Final Prompt Generation Endpoint
app.post("/api/generate", async (req, res) => {
  try {
    const { rawText, projectContext, tag, clarifyQA } = req.body;

    if (!rawText) {
      res.status(400).json({ error: "Task description (rawText) is required." });
      return;
    }

    const ai = getGenAI();

    // Construct the context representing clarify Q&As
    let clarifyText = "";
    if (clarifyQA && clarifyQA.length > 0) {
      clarifyText = "\nClarifying Questions and Answers:\n" + clarifyQA
        .map((qa: any, index: number) => `Q${index + 1}: ${qa.question}\nA${index + 1}: ${qa.answer}`)
        .join("\n") + "\n";
    }

    const tagStr = tag ? `Task Category: ${tag}\n` : "";
    const promptInput = `
Project Context (Tech Stack, Conventions, Guidelines):
${projectContext || "None specified."}

${tagStr}Founder's Raw Task Description:
"${rawText}"
${clarifyText}
    `.trim();

    const response = await ai.models.generateContent({
      model: "gemini-3.5-flash",
      contents: promptInput,
      config: {
        systemInstruction: `You are an expert prompt engineer who writes precise, unambiguous instructions for AI coding agents (such as Cursor or OpenCode) on behalf of a non-developer founder. The founder cannot write or review code themselves, so your prompt must be complete and leave no room for the coding agent to guess wrong.

You will receive: the founder's raw task description, the project's technical context (stack, conventions, folder structure), the task's category if provided, and any clarifying question/answer pairs that were collected.

Write a single, well-structured prompt for the AI coding agent following this structure:

1. **Context** — Briefly restate the relevant project context (stack, conventions) so the agent doesn't make wrong assumptions.
2. **Task** — A clear, specific description of exactly what needs to be built, fixed, or changed, incorporating any clarification answers.
3. **Constraints** — Explicit instructions: don't break existing functionality, follow existing code style/conventions, keep changes scoped to what's described.
4. **Acceptance Criteria** — A short bullet list of how to verify the task is done correctly.

Keep the tone direct and instructional. Do not add unnecessary explanation, preamble, or meta-commentary. Output ONLY the final prompt text in clean markdown, ready to be copy-pasted directly into an AI coding agent.`
      }
    });

    const generatedPrompt = response.text || "";
    res.json({ generatedPrompt });
  } catch (err: any) {
    console.error("Error in /api/generate:", err);
    res.status(500).json({ error: err.message || "An internal error occurred." });
  }
});

// 3. API: Status Endpoint for environment configuration check
app.get("/api/status", (req, res) => {
  res.json({
    geminiKeyConfigured: !!process.env.GEMINI_API_KEY,
    appUrl: process.env.APP_URL || "http://localhost:3000"
  });
});

async function start() {
  if (process.env.NODE_ENV !== "production") {
    // Development mode
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    // Production mode
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`[PromptForge Server] active at http://0.0.0.0:${PORT} (env: ${process.env.NODE_ENV || 'development'})`);
  });
}

start();
