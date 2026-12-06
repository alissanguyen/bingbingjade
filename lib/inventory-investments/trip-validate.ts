const YMD = /^\d{4}-\d{2}-\d{2}$/;
const STATUSES = ["planned", "in_progress", "completed", "archived"];

export function validateTripPayload(body: Record<string, unknown>, mode: "create" | "update") {
  const errors: string[] = [];
  const data: Record<string, unknown> = {};
  const s = (v: unknown) => (typeof v === "string" ? v.trim() || null : null);

  if ("name" in body || mode === "create") {
    data.name = s(body.name);
    if (!data.name) errors.push("Trip name is required.");
  }
  for (const k of ["trip_code", "cities", "description", "notes"]) if (k in body) data[k] = s(body[k]);
  for (const k of ["start_date", "end_date"]) {
    if (!(k in body)) continue;
    const v = s(body[k]);
    if (v && !YMD.test(v)) errors.push(`${k.replace("_", " ")} must be YYYY-MM-DD.`);
    data[k] = v;
  }
  if (data.start_date && data.end_date && (data.end_date as string) < (data.start_date as string)) errors.push("End date is before start date.");
  if ("countries" in body) {
    const raw = Array.isArray(body.countries) ? body.countries : String(body.countries ?? "").split(",");
    data.countries = raw.map((c) => String(c).trim()).filter(Boolean).slice(0, 20);
  }
  if ("status" in body) {
    if (!STATUSES.includes(String(body.status))) errors.push("Invalid status.");
    data.status = body.status;
    if (body.status === "archived") data.archived_at = new Date().toISOString();
    else if (mode === "update") data.archived_at = null;
  }
  return { data, errors };
}
