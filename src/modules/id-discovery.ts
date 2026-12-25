import { identityHandler } from "./id.ts";

export const handler = identityHandler("/.well-known/openid-configuration");
