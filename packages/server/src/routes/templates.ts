/**
 * REST API for agent templates (~/.autonomos/templates/<name>.json).
 *
 * Templates are blueprints for agents — role, system prompt, permission mode.
 * Extracted from the legacy routes/hierarchy.ts on the unified-Agent refactor.
 */

import { Hono } from "hono";
import { refuseTemplatePinsAboveCeiling } from "../agents/permissionCeiling.js";
import { parseTemplatePermissions } from "../agents/permissionInput.js";
import {
  DEPRECATED_CAPABILITIES_NOTE,
  DEPRECATED_TEMPLATE_PERMISSION_MODE_NOTE,
  deleteTemplate,
  getTemplate,
  listTemplates,
  saveTemplate,
} from "../templates.js";
import { parseBody, restCreateTemplateSchema } from "../validation.js";

export const templateRouter = new Hono();

templateRouter.get("/", (c) => {
  try {
    return c.json(listTemplates());
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    return c.json({ error: `Failed to list templates: ${message}` }, 500);
  }
});

templateRouter.post("/", async (c) => {
  const body = await parseBody(c, restCreateTemplateSchema);
  const { name, role, description, systemPrompt } = body;
  // Anything accepted-but-ignored goes back to the caller, not just the log.
  // A 200 with `ok: true` on a request that was only partly honored is how a
  // caller ends up believing it configured something it did not — the same
  // defect class ADR-058 removed from the tool layer.
  const warnings: string[] = [];

  // The canonical `permissions` 400s on a bad value — nobody holds an old
  // spelling of it. A legacy `permissionMode` no longer applies to templates
  // (ADR-168, Q1): never stored, always reported.
  const permissions = parseTemplatePermissions(body.permissions);
  if (!permissions.ok) return c.json({ error: permissions.error }, 400);
  // ADR-169: an agent can't pin a runtime wider than the operator's default.
  const refusal = refuseTemplatePinsAboveCeiling(name, permissions.permissions);
  if (refusal)
    return c.json({ error: refusal, code: "ABOVE_OPERATOR_DEFAULT" }, 403);
  if (body.permissionMode !== undefined) {
    warnings.push(DEPRECATED_TEMPLATE_PERMISSION_MODE_NOTE);
    console.warn(
      `[api/templates] not saving deprecated permissionMode on "${name}"`,
    );
  }

  // Agents spawned before ADR-058 still hold the OLD create_template schema in
  // their context and will keep sending `capabilities` for as long as they run.
  // Declared in the schema (as `unknown`) purely so it survives zod's strip and
  // can be reported here — a silent drop is the defect ADR-058 removed.
  if (body.capabilities !== undefined) {
    warnings.push(DEPRECATED_CAPABILITIES_NOTE);
    console.warn(
      `[api/templates] ignoring deprecated 'capabilities' on "${name}"`,
    );
  }

  try {
    saveTemplate(name, {
      role,
      description,
      systemPrompt,
      permissions: permissions.permissions,
      model: body.model,
    });
    return c.json({
      ok: true,
      message: `Template "${name}" created`,
      ...(warnings.length ? { warnings } : {}),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    return c.json({ error: `Failed to create template: ${message}` }, 500);
  }
});

templateRouter.get("/:name", (c) => {
  const name = c.req.param("name");
  try {
    const template = getTemplate(name);
    if (!template) {
      return c.json({ error: `Template "${name}" not found` }, 404);
    }
    return c.json(template);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    const status = message.includes("Invalid template name") ? 400 : 500;
    return c.json({ error: message }, status);
  }
});

templateRouter.delete("/:name", (c) => {
  const name = c.req.param("name");
  try {
    const removed = deleteTemplate(name);
    if (!removed) {
      return c.json({ error: `Template "${name}" not found` }, 404);
    }
    return c.json({ ok: true, message: `Template "${name}" deleted` });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    return c.json({ error: `Failed to delete template: ${message}` }, 500);
  }
});
