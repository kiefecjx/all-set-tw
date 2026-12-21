import { honoFactory } from "../../platform/hono";
import { listLoans } from "./service";

export const loanRoutes = honoFactory.createApp();
loanRoutes.get("/loans", async (c) => c.json(await listLoans(c.env.DB)));
