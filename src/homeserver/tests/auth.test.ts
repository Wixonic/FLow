import assert from "node:assert/strict";
import { after, test } from "node:test";

import homeserverPackage from "../package.json" with { type: "json" };

import {
	DEFAULT_PASSWORD,
	assertError,
	closeHomeserver,
	configuration,
	loginUser,
	registerUser,
	request,
	requestJson
} from "./helpers.ts";
import type { JsonResult } from "./helpers.ts";

after(closeHomeserver);

test("public endpoints expose versions and login/register flows", async () => {
	const versions = await requestJson("GET", "/_matrix/client/versions");
	assert.equal(versions.status, 200);
	assert.ok(Array.isArray(versions.body.versions));
	assert.ok(versions.body.versions.includes("v1.11"));
	assert.equal(typeof versions.body.unstable_features, "object");

	const flowInfo = await requestJson("GET", "/_flow/v1/info");
	assert.equal(flowInfo.status, 200);
	assert.equal(flowInfo.body.name, "FLow");
	assert.equal(flowInfo.body.version, homeserverPackage.version);
	assert.equal(flowInfo.body.api_version, "v1");
	assert.equal(typeof flowInfo.body.server, "string");

	const loginFlows = await requestJson("GET", "/_matrix/client/v3/login");
	assert.equal(loginFlows.status, 200);
	assert.deepEqual(loginFlows.body.flows, [{ type: "m.login.password" }]);

	const registerFlows = await requestJson("GET", "/_matrix/client/v3/register");
	assert.equal(registerFlows.status, 200);
	assert.deepEqual(registerFlows.body.flows, [{ stages: ["m.login.dummy"] }]);

	const missing = await requestJson("GET", "/_matrix/client/v3/does_not_exist");
	assertError(missing, 404, "M_UNRECOGNIZED");

	const methodNotAllowed = await requestJson("DELETE", "/_matrix/client/versions");
	assertError(methodNotAllowed, 405, "M_UNRECOGNIZED");
});

test("client routes require a valid access token", async () => {
	const missing = await requestJson("GET", "/_matrix/client/v3/account/whoami");
	assertError(missing, 401, "M_MISSING_TOKEN");

	const invalidHeader = await requestJson("GET", "/_matrix/client/v3/account/whoami", {
		headers: {
			authorization: "Token not-bearer"
		}
	});
	assertError(invalidHeader, 401, "M_UNKNOWN_TOKEN");

	const unknownToken = await requestJson("GET", "/_matrix/client/v3/account/whoami", {
		token: "flow_unknown"
	});
	assertError(unknownToken, 401, "M_UNKNOWN_TOKEN");
});

test("registration requires UIA and validates account parameters", async () => {
	const challenge = await requestJson("POST", "/_matrix/client/v3/register", {
		body: {}
	});
	assertError(challenge, 401, "M_FORBIDDEN");
	assert.equal(typeof challenge.body.session, "string");
	assert.deepEqual(challenge.body.flows, [{ stages: ["m.login.dummy"] }]);
	assert.deepEqual(challenge.body.completed, []);
	assert.deepEqual(challenge.body.params, {});

	const emptyChallenge = await requestJson("POST", "/_matrix/client/v3/register", {
		headers: {
			"content-type": "application/json"
		},
		rawBody: ""
	});
	assertError(emptyChallenge, 401, "M_FORBIDDEN");

	const missingUsername = await requestJson("POST", "/_matrix/client/v3/register", {
		body: {
			auth: { type: "m.login.dummy" }
		}
	});
	assertError(missingUsername, 400, "M_BAD_JSON");

	const weakPassword = await requestJson("POST", "/_matrix/client/v3/register", {
		body: {
			username: "weakuser",
			password: "short",
			auth: { type: "m.login.dummy" }
		}
	});
	assertError(weakPassword, 400, "M_WEAK_PASSWORD");

	const reserved = await requestJson("POST", "/_matrix/client/v3/register", {
		body: {
			username: "admin",
			password: DEFAULT_PASSWORD,
			auth: { type: "m.login.dummy" }
		}
	});
	assertError(reserved, 400, "M_INVALID_USERNAME");

	const dryRun = await requestJson("POST", "/_matrix/client/v3/register", {
		body: {
			username: "dryrunuser",
			dry_run: true
		}
	});
	assert.equal(dryRun.status, 200);
	assert.deepEqual(dryRun.body, {});

	const available = await requestJson("GET", "/_matrix/client/v3/register/available?username=dryrunuser");
	assert.equal(available.status, 200);
	assert.equal(available.body.available, true);

	const inhibited = await requestJson("POST", "/_matrix/client/v3/register", {
		body: {
			username: "inhibiteduser",
			password: DEFAULT_PASSWORD,
			inhibit_login: true,
			auth: { type: "m.login.dummy" }
		}
	});
	assert.equal(inhibited.status, 200);
	assert.equal(inhibited.body.user_id, "@inhibiteduser:flow.test");
	assert.equal(inhibited.body.access_token, undefined);

	const alreadyInUse = await requestJson("GET", "/_matrix/client/v3/register/available?username=inhibiteduser");
	assertError(alreadyInUse, 400, "M_USER_IN_USE");

	const duplicate = await requestJson("POST", "/_matrix/client/v3/register", {
		body: {
			username: "inhibiteduser",
			password: DEFAULT_PASSWORD,
			auth: { type: "m.login.dummy" }
		}
	});
	assertError(duplicate, 400, "M_USER_IN_USE");

	const session = await registerUser("auth");
	assert.equal(session.userId, `@${session.localpart}:${configuration.server.name}`);
	assert.ok(session.accessToken.startsWith("flow_"));
	assert.equal(typeof session.deviceId, "string");
});

test("login returns tokens and whoami reports the session", async () => {
	const session = await registerUser("login");

	const wrongPassword = await requestJson("POST", "/_matrix/client/v3/login", {
		body: {
			type: "m.login.password",
			identifier: {
				type: "m.id.user",
				user: session.userId
			},
			password: "not the right password"
		}
	});
	assertError(wrongPassword, 403, "M_FORBIDDEN");

	const unknownUser = await requestJson("POST", "/_matrix/client/v3/login", {
		body: {
			type: "m.login.password",
			user: "nobody",
			password: DEFAULT_PASSWORD
		}
	});
	assertError(unknownUser, 403, "M_FORBIDDEN");

	const unsupported = await requestJson("POST", "/_matrix/client/v3/login", {
		body: {
			type: "m.login.token"
		}
	});
	assertError(unsupported, 403, "M_FORBIDDEN");

	const loggedIn = await loginUser(session.userId, session.password, {
		device_id: "TESTDEVICE",
		initial_device_display_name: "Test device"
	});
	assert.equal(loggedIn.userId, session.userId);
	assert.equal(loggedIn.deviceId, "TESTDEVICE");
	assert.notEqual(loggedIn.accessToken, session.accessToken);

	const whoami = await requestJson("GET", "/_matrix/client/v3/account/whoami", {
		token: loggedIn.accessToken
	});
	assert.equal(whoami.status, 200);
	assert.deepEqual(whoami.body, {
		user_id: session.userId,
		device_id: "TESTDEVICE",
		is_guest: false
	});

	const devices = await requestJson("GET", "/_matrix/client/v3/devices", {
		token: loggedIn.accessToken
	});
	assert.equal(devices.status, 200);
	const device = devices.body.devices.find((item: any) => item.device_id === "TESTDEVICE");
	assert.ok(device);
	assert.equal(device.display_name, "Test device");
});

test("logout revokes only the current session and logout/all revokes every session", async () => {
	const session = await registerUser("logout");
	const second = await loginUser(session.userId, session.password);

	const logout = await requestJson("POST", "/_matrix/client/v3/logout", {
		token: session.accessToken
	});
	assert.equal(logout.status, 200);

	const revoked = await requestJson("GET", "/_matrix/client/v3/account/whoami", {
		token: session.accessToken
	});
	assertError(revoked, 401, "M_UNKNOWN_TOKEN");

	const stillValid = await requestJson("GET", "/_matrix/client/v3/account/whoami", {
		token: second.accessToken
	});
	assert.equal(stillValid.status, 200);

	// Spec: logout deletes the device, it does not just revoke its token.
	const devicesAfterLogout = await requestJson("GET", "/_matrix/client/v3/devices", {
		token: second.accessToken
	});
	assert.equal(devicesAfterLogout.status, 200);
	assert.ok(!devicesAfterLogout.body.devices.some((device: any) => device.device_id === session.deviceId));
	assert.ok(devicesAfterLogout.body.devices.some((device: any) => device.device_id === second.deviceId));

	const third = await loginUser(session.userId, session.password);
	const logoutAll = await requestJson("POST", "/_matrix/client/v3/logout/all", {
		token: second.accessToken
	});
	assert.equal(logoutAll.status, 200);

	for (const token of [second.accessToken, third.accessToken]) {
		const result = await requestJson("GET", "/_matrix/client/v3/account/whoami", {
			token
		});
		assertError(result, 401, "M_UNKNOWN_TOKEN");
	}

	// Spec: logout/all deletes every device for the user.
	const reloggedIn = await loginUser(session.userId, session.password);
	const devicesAfterLogoutAll = await requestJson("GET", "/_matrix/client/v3/devices", {
		token: reloggedIn.accessToken
	});
	assert.equal(devicesAfterLogoutAll.status, 200);
	assert.deepEqual(devicesAfterLogoutAll.body.devices.map((device: any) => device.device_id), [reloggedIn.deviceId]);
});

test("device management lists, updates and deletes devices", async () => {
	const session = await registerUser("devices");
	const second = await loginUser(session.userId, session.password, {
		device_id: "SECONDDEV",
		initial_device_display_name: "Second"
	});

	const list = await requestJson("GET", "/_matrix/client/v3/devices", {
		token: session.accessToken
	});
	assert.equal(list.status, 200);
	assert.ok(list.body.devices.some((device: any) => device.device_id === "SECONDDEV"));

	const get = await requestJson("GET", "/_matrix/client/v3/devices/SECONDDEV", {
		token: session.accessToken
	});
	assert.equal(get.status, 200);
	assert.equal(get.body.device_id, "SECONDDEV");
	assert.equal(get.body.display_name, "Second");

	const update = await requestJson("PUT", "/_matrix/client/v3/devices/SECONDDEV", {
		token: session.accessToken,
		body: {
			display_name: "Renamed"
		}
	});
	assert.equal(update.status, 200);

	const updated = await requestJson("GET", "/_matrix/client/v3/devices/SECONDDEV", {
		token: session.accessToken
	});
	assert.equal(updated.body.display_name, "Renamed");

	const missingDevice = await requestJson("GET", "/_matrix/client/v3/devices/DOESNOTEXIST", {
		token: session.accessToken
	});
	assertError(missingDevice, 404, "M_NOT_FOUND");

	const deleteChallenge = await requestJson("POST", "/_matrix/client/v3/delete_devices", {
		token: session.accessToken,
		body: {
			devices: ["SECONDDEV"]
		}
	});
	assertError(deleteChallenge, 401, "M_FORBIDDEN");
	assert.deepEqual(deleteChallenge.body.flows, [{ stages: ["m.login.password"] }]);
	assert.equal(typeof deleteChallenge.body.session, "string");

	const deleteResult = await requestJson("POST", "/_matrix/client/v3/delete_devices", {
		token: session.accessToken,
		body: {
			devices: ["SECONDDEV"],
			auth: {
				type: "m.login.password",
				identifier: {
					type: "m.id.user",
					user: session.userId
				},
				password: session.password,
				session: deleteChallenge.body.session
			}
		}
	});
	assert.equal(deleteResult.status, 200);

	const revoked = await requestJson("GET", "/_matrix/client/v3/account/whoami", {
		token: second.accessToken
	});
	assertError(revoked, 401, "M_UNKNOWN_TOKEN");

	const third = await loginUser(session.userId, session.password, {
		device_id: "THIRDDEV"
	});
	const deleteSingle = await requestJson("DELETE", "/_matrix/client/v3/devices/THIRDDEV", {
		token: session.accessToken
	});
	assert.equal(deleteSingle.status, 200);
	const thirdRevoked = await requestJson("GET", "/_matrix/client/v3/account/whoami", {
		token: third.accessToken
	});
	assertError(thirdRevoked, 401, "M_UNKNOWN_TOKEN");
});

test("password change requires UIA and revokes other sessions", async () => {
	const session = await registerUser("password");
	const second = await loginUser(session.userId, session.password);

	const challenge = await requestJson("POST", "/_matrix/client/v3/account/password", {
		token: session.accessToken,
		body: {
			new_password: "a brand new password"
		}
	});
	assertError(challenge, 401, "M_FORBIDDEN");
	assert.deepEqual(challenge.body.flows, [{ stages: ["m.login.password"] }]);
	assert.equal(typeof challenge.body.session, "string");

	const wrongPassword = await requestJson("POST", "/_matrix/client/v3/account/password", {
		token: session.accessToken,
		body: {
			new_password: "a brand new password",
			auth: {
				type: "m.login.password",
				identifier: {
					type: "m.id.user",
					user: session.userId
				},
				password: "wrong password",
				session: challenge.body.session
			}
		}
	});
	assertError(wrongPassword, 401, "M_FORBIDDEN");
	assert.equal(wrongPassword.body.session, challenge.body.session);

	const changed = await requestJson("POST", "/_matrix/client/v3/account/password", {
		token: session.accessToken,
		body: {
			new_password: "a brand new password",
			auth: {
				type: "m.login.password",
				identifier: {
					type: "m.id.user",
					user: session.userId
				},
				password: session.password,
				session: challenge.body.session
			}
		}
	});
	assert.equal(changed.status, 200);

	const currentStillValid = await requestJson("GET", "/_matrix/client/v3/account/whoami", {
		token: session.accessToken
	});
	assert.equal(currentStillValid.status, 200);

	const otherRevoked = await requestJson("GET", "/_matrix/client/v3/account/whoami", {
		token: second.accessToken
	});
	assertError(otherRevoked, 401, "M_UNKNOWN_TOKEN");

	// Spec: a password change logs out (and deletes) the other devices
	// by default, while the current device survives.
	const devicesAfterPasswordChange = await requestJson("GET", "/_matrix/client/v3/devices", {
		token: session.accessToken
	});
	assert.equal(devicesAfterPasswordChange.status, 200);
	assert.deepEqual(devicesAfterPasswordChange.body.devices.map((device: any) => device.device_id), [session.deviceId]);

	const oldLogin = await requestJson("POST", "/_matrix/client/v3/login", {
		body: {
			type: "m.login.password",
			identifier: {
				type: "m.id.user",
				user: session.userId
			},
			password: session.password
		}
	});
	assertError(oldLogin, 403, "M_FORBIDDEN");

	const newLogin = await loginUser(session.userId, "a brand new password");
	assert.equal(newLogin.userId, session.userId);
});

test("account deactivation requires UIA and permanently disables the account", async () => {
	const session = await registerUser("deactivate");

	const challenge = await requestJson("POST", "/_matrix/client/v3/account/deactivate", {
		token: session.accessToken,
		body: {}
	});
	assertError(challenge, 401, "M_FORBIDDEN");
	assert.deepEqual(challenge.body.flows, [{ stages: ["m.login.password"] }]);

	const deactivated = await requestJson("POST", "/_matrix/client/v3/account/deactivate", {
		token: session.accessToken,
		body: {
			auth: {
				type: "m.login.password",
				identifier: {
					type: "m.id.user",
					user: session.userId
				},
				password: session.password,
				session: challenge.body.session
			}
		}
	});
	assert.equal(deactivated.status, 200);
	assert.deepEqual(deactivated.body, {
		id_server_unbind_result: "no-support"
	});

	const revoked = await requestJson("GET", "/_matrix/client/v3/account/whoami", {
		token: session.accessToken
	});
	assertError(revoked, 401, "M_UNKNOWN_TOKEN");

	const login = await requestJson("POST", "/_matrix/client/v3/login", {
		body: {
			type: "m.login.password",
			identifier: {
				type: "m.id.user",
				user: session.userId
			},
			password: session.password
		}
	});
	assertError(login, 403, "M_FORBIDDEN");
});

test("source address rate limiting returns 429 with retry information", async () => {
	const address = "203.0.113.250";
	let limited: JsonResult | undefined;

	for (let index = 0; index < 140; index++) {
		const result = await requestJson("GET", `/_matrix/client/v3/register/available?username=ratelimit${index}`, {
			ip: address
		});

		if (result.status === 429) {
			limited = result;
			break;
		}

		assert.equal(result.status, 200);
	}

	assert.ok(limited, "Expected the source address to be rate limited");
	assertError(limited, 429, "M_LIMIT_EXCEEDED");
	assert.equal(typeof limited.body.retry_after_ms, "number");
	assert.ok(limited.body.retry_after_ms > 0);
	const retryAfter = Number(limited.headers.get("retry-after"));
	assert.ok(Number.isFinite(retryAfter) && retryAfter >= 1);
});

test("non-JSON bodies and malformed JSON are rejected", async () => {
	const result = await requestJson("POST", "/_matrix/client/v3/login", {
		headers: {
			"content-type": "text/plain"
		},
		rawBody: "not json"
	});
	assertError(result, 400, "M_NOT_JSON");

	const malformed = await requestJson("POST", "/_matrix/client/v3/login", {
		headers: {
			"content-type": "application/json"
		},
		rawBody: "{not json"
	});
	assertError(malformed, 400, "M_BAD_JSON");

	const response = await request("GET", "/_matrix/client/v3/not-found");
	assert.equal(response.status, 404);
});
