import assert from "node:assert/strict";
import { test } from "node:test";

import { configuration, registerUser, requestJson } from "./helpers.ts";

test("OpenID request tokens are scoped to the authenticated user and resolve through federation userinfo", async () => {
	const user = await registerUser("openid");

	const created = await requestJson("POST", `/_matrix/client/v3/user/${encodeURIComponent(user.userId)}/openid/request_token`, {
		token: user.accessToken,
		body: {}
	});
	assert.equal(created.status, 200);
	assert.equal(created.body.token_type, "Bearer");
	assert.equal(created.body.matrix_server_name, configuration.server.name);
	assert.equal(created.body.expires_in, 3600);
	assert.equal(typeof created.body.access_token, "string");

	const info = await requestJson("GET", `/_matrix/federation/v1/openid/userinfo?access_token=${encodeURIComponent(created.body.access_token)}`);
	assert.equal(info.status, 200);
	assert.deepEqual(info.body, { sub: user.userId });

	const bearer = await requestJson("GET", "/_matrix/federation/v1/openid/userinfo", {
		headers: { authorization: `Bearer ${created.body.access_token}` }
	});
	assert.equal(bearer.status, 200);
	assert.deepEqual(bearer.body, { sub: user.userId });

	const unknown = await requestJson("GET", "/_matrix/federation/v1/openid/userinfo?access_token=not-a-token");
	assert.equal(unknown.status, 401);

	const otherUser = await requestJson("POST", `/_matrix/client/v3/user/${encodeURIComponent("@someone:elsewhere.test")}/openid/request_token`, {
		token: user.accessToken,
		body: {}
	});
	assert.equal(otherUser.status, 403);
});
