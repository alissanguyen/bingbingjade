import { createClient } from "@supabase/supabase-js";
import { isSharedDataTestDeployment } from "./test-environment";
import { guardTestDeploymentWrites } from "./supabase-write-guard";

// Server-only — never import this in client components
const client = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

// On a restricted test deployment (Preview: shared production database) the
// service client can only write what customer-account testing needs; see
// lib/supabase-write-guard.ts. Production and local runs are unchanged.
export const supabaseAdmin = isSharedDataTestDeployment() ? guardTestDeploymentWrites(client) : client;
