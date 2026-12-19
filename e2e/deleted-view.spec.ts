import { expect, test, type Page } from "@playwright/test";
import { goto, loginAsAxisAgent, loginAsTenantAdmin } from "./fixtures.js";

// The "Records shown" select is a promise about the API: only a soft-deleting
// resource registers restore and answers `?deleted=1`; a hard-delete resource is
// a 400 (apps/api/src/crud.ts:346). The spec's `softDelete` flag now decides,
// and spec.endpoints.test.ts pins the flag to the contract. These two journeys
// prove the pair on a real screen of each kind — before the flag, both showed
// the select and the hard-delete one answered `has no soft delete`.
//
// `axis:tasks:write` is the tasks tab's remove permission and axis.agent holds
// it; `axis`'s tasks resource has no deletedAt. The tenant admin's `core:*:*`
// holds core:users:delete, and users soft-deletes.

const deletedSelect = (page: Page) =>
  page.getByRole("combobox", { name: "Records shown", exact: true });

test("a hard-delete resource offers no deleted view", async ({ page }) => {
  await loginAsAxisAgent(page);
  await goto(page, "/axis/tasks");
  await expect(page.getByRole("heading", { level: 1 })).toContainText(/tasks/i);
  await expect(deletedSelect(page)).toHaveCount(0);
});

test("a soft-delete resource still offers the deleted view", async ({ page }) => {
  await loginAsTenantAdmin(page);
  await goto(page, "/admin/users");
  await expect(page.getByRole("heading", { level: 1 })).toContainText(/people/i);
  await expect(deletedSelect(page)).toBeVisible();
});
