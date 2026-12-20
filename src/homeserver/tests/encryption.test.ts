import assert from "node:assert/strict";
import { after, test } from "node:test";

import {
	assertError,
	closeHomeserver,
	registerUser,
	requestJson,
	sync,
	type TestSession
} from "./helpers.ts";

after(closeHomeserver);

function deviceKeys(session: TestSession, extra: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		user_id: session.userId,
		device_id: session.deviceId,
		algorithms: ["m.olm.v1.curve25519-aes-sha2", "m.megolm.v1.aes-sha2"],
		keys: {
			[`curve25519:${session.deviceId}`]: "curve25519-key",
			[`ed25519:${session.deviceId}`]: "ed25519-key"
		},
		signatures: {
			[session.userId]: {
				[`ed25519:${session.deviceId}`]: "signature"
			}
		},
		...extra
	};
};

async function uploadDeviceKeys(session: TestSession): Promise<void> {
	const result = await requestJson("POST", "/_matrix/client/v3/keys/upload", {
		token: session.accessToken,
		body: {
			device_keys: deviceKeys(session)
		}
	});

	assert.equal(result.status, 200, JSON.stringify(result.body));
};

async function crossSigningKeys(session: TestSession): Promise<Record<string, unknown>> {
	return {
		master_key: {
			user_id: session.userId,
			usage: ["master"],
			keys: {
				"ed25519:MASTERKEY": "master-key"
			}
		},
		self_signing_key: {
			user_id: session.userId,
			usage: ["self_signing"],
			keys: {
				"ed25519:SELFSIGNING": "self-signing-key"
			}
		},
		user_signing_key: {
			user_id: session.userId,
			usage: ["user_signing"],
			keys: {
				"ed25519:USERSIGNING": "user-signing-key"
			}
		}
	};
};

async function uploadCrossSigning(session: TestSession): Promise<void> {
	const keys = await crossSigningKeys(session);
	const challenge = await requestJson("POST", "/_matrix/client/v3/keys/device_signing/upload", {
		token: session.accessToken,
		body: keys
	});

	assertError(challenge, 401, "M_FORBIDDEN");
	assert.equal(typeof challenge.body.session, "string");
	assert.deepEqual(challenge.body.flows, [{ stages: ["m.login.password"] }]);

	const result = await requestJson("POST", "/_matrix/client/v3/keys/device_signing/upload", {
		token: session.accessToken,
		body: {
			...keys,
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

	assert.equal(result.status, 200, JSON.stringify(result.body));
};

test("device keys and one-time keys can be uploaded and queried", async () => {
	const session = await registerUser("keys");

	const upload = await requestJson("POST", "/_matrix/client/v3/keys/upload", {
		token: session.accessToken,
		body: {
			device_keys: deviceKeys(session),
			one_time_keys: {
				"signed_curve25519:AAAAAQ": {
					key: "one-time-key"
				},
				"signed_curve25519:AAAAAg": {
					key: "second-one-time-key"
				}
			}
		}
	});
	assert.equal(upload.status, 200);
	assert.deepEqual(upload.body.one_time_key_counts, {
		signed_curve25519: 2
	});

	const query = await requestJson("POST", "/_matrix/client/v3/keys/query", {
		token: session.accessToken,
		body: {
			device_keys: {
				[session.userId]: []
			}
		}
	});
	assert.equal(query.status, 200);
	assert.ok(query.body.device_keys[session.userId][session.deviceId]);
	assert.equal(query.body.device_keys[session.userId][session.deviceId].user_id, session.userId);
	assert.deepEqual(query.body.master_keys, {});
	assert.deepEqual(query.body.failures, {});

	const byDevice = await requestJson("POST", "/_matrix/client/v3/keys/query", {
		token: session.accessToken,
		body: {
			device_keys: {
				[session.userId]: [session.deviceId]
			}
		}
	});
	assert.ok(byDevice.body.device_keys[session.userId][session.deviceId]);

	const unknownDevice = await requestJson("POST", "/_matrix/client/v3/keys/query", {
		token: session.accessToken,
		body: {
			device_keys: {
				[session.userId]: ["UNKNOWN"]
			}
		}
	});
	assert.equal(unknownDevice.status, 200);
	assert.deepEqual(unknownDevice.body.device_keys, {});

	const wrongUser = await requestJson("POST", "/_matrix/client/v3/keys/upload", {
		token: session.accessToken,
		body: {
			device_keys: deviceKeys(session, {
				user_id: "@someone-else:flow.test"
			})
		}
	});
	assertError(wrongUser, 403, "M_FORBIDDEN");

	const wrongDevice = await requestJson("POST", "/_matrix/client/v3/keys/upload", {
		token: session.accessToken,
		body: {
			device_keys: deviceKeys(session, {
				device_id: "OTHERDEVICE"
			})
		}
	});
	assertError(wrongDevice, 403, "M_FORBIDDEN");

	const invalidQuery = await requestJson("POST", "/_matrix/client/v3/keys/query", {
		token: session.accessToken,
		body: {
			device_keys: {
				[session.userId]: "all"
			}
		}
	});
	assert.equal(invalidQuery.status, 400);

	const missingQuery = await requestJson("POST", "/_matrix/client/v3/keys/query", {
		token: session.accessToken,
		body: {}
	});
	assertError(missingQuery, 400, "M_BAD_JSON");
});

test("one-time keys are claimed once and removed", async () => {
	const session = await registerUser("claim");

	const upload = await requestJson("POST", "/_matrix/client/v3/keys/upload", {
		token: session.accessToken,
		body: {
			one_time_keys: {
				"signed_curve25519:CLAIM1": {
					key: "claim-key"
				}
			}
		}
	});
	assert.equal(upload.status, 200);

	const claim = await requestJson("POST", "/_matrix/client/v3/keys/claim", {
		token: session.accessToken,
		body: {
			one_time_keys: {
				[session.userId]: {
					[session.deviceId]: "signed_curve25519"
				}
			}
		}
	});
	assert.equal(claim.status, 200);
	const claimed = claim.body.one_time_keys[session.userId][session.deviceId];
	assert.ok(claimed["signed_curve25519:CLAIM1"]);
	assert.deepEqual(claimed["signed_curve25519:CLAIM1"], {
		key: "claim-key"
	});
	assert.deepEqual(claim.body.failures, {});

	const secondClaim = await requestJson("POST", "/_matrix/client/v3/keys/claim", {
		token: session.accessToken,
		body: {
			one_time_keys: {
				[session.userId]: {
					[session.deviceId]: "signed_curve25519"
				}
			}
		}
	});
	assert.equal(secondClaim.status, 200);
	assert.deepEqual(secondClaim.body.one_time_keys, {});

	const counts = await requestJson("POST", "/_matrix/client/v3/keys/upload", {
		token: session.accessToken,
		body: {}
	});
	assert.equal(counts.status, 200);
	assert.deepEqual(counts.body.one_time_key_counts, {});

	const invalidKey = await requestJson("POST", "/_matrix/client/v3/keys/upload", {
		token: session.accessToken,
		body: {
			one_time_keys: {
				"missing-separator": {
					key: "value"
				}
			}
		}
	});
	assertError(invalidKey, 400, "M_INVALID_PARAM");
});

test("fallback keys are served when one-time keys run out and reported in sync", async () => {
	const session = await registerUser("fallback");

	const upload = await requestJson("POST", "/_matrix/client/v3/keys/upload", {
		token: session.accessToken,
		body: {
			one_time_keys: {
				"signed_curve25519:FBOTK1": {
					key: "one-time-key"
				}
			},
			fallback_keys: {
				"signed_curve25519:FBKEY1": {
					key: "fallback-key",
					fallback: true,
					signatures: {
						[session.userId]: {
							[`ed25519:${session.deviceId}`]: "signature"
						}
					}
				}
			}
		}
	});
	assert.equal(upload.status, 200, JSON.stringify(upload.body));

	const beforeSync = await sync(session);
	assert.deepEqual(beforeSync.device_unused_fallback_key_types, ["signed_curve25519"]);

	const claimBody = {
		one_time_keys: {
			[session.userId]: {
				[session.deviceId]: "signed_curve25519"
			}
		}
	};

	const firstClaim = await requestJson("POST", "/_matrix/client/v3/keys/claim", {
		token: session.accessToken,
		body: claimBody
	});
	assert.equal(firstClaim.status, 200);
	assert.ok(firstClaim.body.one_time_keys[session.userId][session.deviceId]["signed_curve25519:FBOTK1"]);

	// One-time keys exhausted: the fallback key is served instead, and
	// unlike a one-time key it is not consumed.
	const secondClaim = await requestJson("POST", "/_matrix/client/v3/keys/claim", {
		token: session.accessToken,
		body: claimBody
	});
	assert.equal(secondClaim.status, 200);
	assert.deepEqual(secondClaim.body.one_time_keys[session.userId][session.deviceId]["signed_curve25519:FBKEY1"].key, "fallback-key");

	const thirdClaim = await requestJson("POST", "/_matrix/client/v3/keys/claim", {
		token: session.accessToken,
		body: claimBody
	});
	assert.equal(thirdClaim.status, 200);
	assert.ok(thirdClaim.body.one_time_keys[session.userId][session.deviceId]["signed_curve25519:FBKEY1"]);

	const afterSync = await sync(session);
	assert.deepEqual(afterSync.device_unused_fallback_key_types, []);
});

test("cross-signing keys require user-interactive authentication", async () => {
	const session = await registerUser("cross");
	const other = await registerUser("cross-other");

	await uploadDeviceKeys(session);
	await uploadCrossSigning(session);

	const selfQuery = await requestJson("POST", "/_matrix/client/v3/keys/query", {
		token: session.accessToken,
		body: {
			device_keys: {
				[session.userId]: []
			}
		}
	});
	assert.equal(selfQuery.status, 200);
	assert.ok(selfQuery.body.master_keys[session.userId]);
	assert.ok(selfQuery.body.self_signing_keys[session.userId]);
	assert.ok(selfQuery.body.user_signing_keys[session.userId]);
	assert.equal(selfQuery.body.master_keys[session.userId].user_id, session.userId);

	const otherQuery = await requestJson("POST", "/_matrix/client/v3/keys/query", {
		token: other.accessToken,
		body: {
			device_keys: {
				[session.userId]: []
			}
		}
	});
	assert.equal(otherQuery.status, 200);
	assert.ok(otherQuery.body.master_keys[session.userId]);
	assert.ok(otherQuery.body.self_signing_keys[session.userId]);
	assert.deepEqual(otherQuery.body.user_signing_keys, {});

	const sameKeys = await crossSigningKeys(session);
	const unchanged = await requestJson("POST", "/_matrix/client/v3/keys/device_signing/upload", {
		token: session.accessToken,
		body: sameKeys
	});
	assert.equal(unchanged.status, 200);
	assert.deepEqual(unchanged.body, {});

	const replaced = await crossSigningKeys(session);
	const replacedMaster = {
		user_id: session.userId,
		usage: ["master"],
		keys: {
			"ed25519:NEWMASTER": "new-master-key"
		}
	};
	const changed = await requestJson("POST", "/_matrix/client/v3/keys/device_signing/upload", {
		token: session.accessToken,
		body: {
			...replaced,
			master_key: replacedMaster
		}
	});
	assertError(changed, 401, "M_FORBIDDEN");

	const wrongPassword = await requestJson("POST", "/_matrix/client/v3/keys/device_signing/upload", {
		token: session.accessToken,
		body: {
			...replaced,
			master_key: replacedMaster,
			auth: {
				type: "m.login.password",
				identifier: {
					type: "m.id.user",
					user: session.userId
				},
				password: "wrong password",
				session: changed.body.session
			}
		}
	});
	assertError(wrongPassword, 401, "M_FORBIDDEN");
});

test("uploaded signatures are merged and failures reported", async () => {
	const session = await registerUser("signature");
	const other = await registerUser("signature-other");

	await uploadDeviceKeys(session);
	await uploadCrossSigning(session);

	const signed = await requestJson("POST", "/_matrix/client/v3/keys/signatures/upload", {
		token: session.accessToken,
		body: {
			[session.userId]: {
				[session.deviceId]: {
					signatures: {
						[session.userId]: {
							"ed25519:MASTERKEY": "cross-signature"
						}
					}
				}
			}
		}
	});
	assert.equal(signed.status, 200);
	assert.deepEqual(signed.body.failures, {});

	const query = await requestJson("POST", "/_matrix/client/v3/keys/query", {
		token: session.accessToken,
		body: {
			device_keys: {
				[session.userId]: [session.deviceId]
			}
		}
	});
	const signatures = query.body.device_keys[session.userId][session.deviceId].signatures;
	assert.equal(signatures[session.userId]["ed25519:MASTERKEY"], "cross-signature");
	assert.equal(signatures[session.userId][`ed25519:${session.deviceId}`], "signature");

	// Clients re-upload their identity keys on every sync loop, without
	// the cross-signing signature merged in above. That must not drop
	// the verification of the device.
	await uploadDeviceKeys(session);
	const afterReupload = await requestJson("POST", "/_matrix/client/v3/keys/query", {
		token: session.accessToken,
		body: {
			device_keys: {
				[session.userId]: [session.deviceId]
			}
		}
	});
	assert.equal(afterReupload.status, 200);
	const preservedSignatures = afterReupload.body.device_keys[session.userId][session.deviceId].signatures;
	assert.equal(preservedSignatures[session.userId]["ed25519:MASTERKEY"], "cross-signature");
	assert.equal(preservedSignatures[session.userId][`ed25519:${session.deviceId}`], "signature");

	const foreignSignature = await requestJson("POST", "/_matrix/client/v3/keys/signatures/upload", {
		token: session.accessToken,
		body: {
			[other.userId]: {
				OTHERDEVICE: {
					signatures: {
						[other.userId]: {
							"ed25519:OTHERKEY": "foreign"
						}
					}
				}
			}
		}
	});
	assert.equal(foreignSignature.status, 200);
	assert.equal(foreignSignature.body.failures[other.userId].OTHERDEVICE.errcode, "M_INVALID_SIGNATURE");

	const missingKey = await requestJson("POST", "/_matrix/client/v3/keys/signatures/upload", {
		token: session.accessToken,
		body: {
			[session.userId]: {
				MISSINGDEVICE: {
					signatures: {
						[session.userId]: {
							"ed25519:MASTERKEY": "signature"
						}
					}
				}
			}
		}
	});
	assert.equal(missingKey.status, 200);
	assert.equal(missingKey.body.failures[session.userId].MISSINGDEVICE.errcode, "M_NOT_FOUND");

	const invalidBody = await requestJson("POST", "/_matrix/client/v3/keys/signatures/upload", {
		token: session.accessToken,
		body: {
			[session.userId]: "not-an-object"
		}
	});
	assertError(invalidBody, 400, "M_BAD_JSON");
});

test("key backups enforce versioning and store room keys", async () => {
	const session = await registerUser("backup");
	const roomIdentifier = "!backup-room:flow.test";

	const missing = await requestJson("GET", "/_matrix/client/v3/room_keys/version", {
		token: session.accessToken
	});
	assertError(missing, 404, "M_NOT_FOUND");

	const created = await requestJson("POST", "/_matrix/client/v3/room_keys/version", {
		token: session.accessToken,
		body: {
			algorithm: "m.megolm_backup.v1.curve25519-aes-sha2",
			auth_data: {
				public_key: "backup-public-key"
			}
		}
	});
	assert.equal(created.status, 200);
	assert.equal(created.body.version, "1");

	const version = await requestJson("GET", "/_matrix/client/v3/room_keys/version", {
		token: session.accessToken
	});
	assert.equal(version.status, 200);
	assert.equal(version.body.version, "1");
	assert.equal(version.body.algorithm, "m.megolm_backup.v1.curve25519-aes-sha2");
	assert.deepEqual(version.body.auth_data, {
		public_key: "backup-public-key"
	});
	assert.equal(version.body.count, 0);

	const written = await requestJson("PUT", "/_matrix/client/v3/room_keys/keys?version=1", {
		token: session.accessToken,
		body: {
			rooms: {
				[roomIdentifier]: {
					sessions: {
						"session-1": {
							first_message_index: 0,
							forwarded_count: 0,
							is_verified: true,
							session_data: {
								ciphertext: "encrypted-session"
							}
						}
					}
				}
			}
		}
	});
	assert.equal(written.status, 200);
	assert.equal(written.body.count, 1);

	const keys = await requestJson("GET", "/_matrix/client/v3/room_keys/keys?version=1", {
		token: session.accessToken
	});
	assert.equal(keys.status, 200);
	assert.ok(keys.body.rooms[roomIdentifier].sessions["session-1"]);

	const roomKeys = await requestJson("GET", `/_matrix/client/v3/room_keys/keys/${encodeURIComponent(roomIdentifier)}?version=1`, {
		token: session.accessToken
	});
	assert.equal(roomKeys.status, 200);
	assert.ok(roomKeys.body.sessions["session-1"]);

	const sessionKeys = await requestJson("GET", `/_matrix/client/v3/room_keys/keys/${encodeURIComponent(roomIdentifier)}/session-1?version=1`, {
		token: session.accessToken
	});
	assert.equal(sessionKeys.status, 200);
	assert.equal(sessionKeys.body.session_data.ciphertext, "encrypted-session");

	const invalidContent = await requestJson("PUT", `/_matrix/client/v3/room_keys/keys/${encodeURIComponent(roomIdentifier)}/session-2?version=1`, {
		token: session.accessToken,
		body: {
			session_data: {},
			first_message_index: -1,
			forwarded_count: 0,
			is_verified: false
		}
	});
	assertError(invalidContent, 400, "M_BAD_JSON");

	const missingVersion = await requestJson("PUT", "/_matrix/client/v3/room_keys/keys", {
		token: session.accessToken,
		body: {
			rooms: {}
		}
	});
	assertError(missingVersion, 400, "M_INVALID_PARAM");

	const second = await requestJson("POST", "/_matrix/client/v3/room_keys/version", {
		token: session.accessToken,
		body: {
			algorithm: "m.megolm_backup.v1.curve25519-aes-sha2",
			auth_data: {}
		}
	});
	assert.equal(second.status, 200);
	assert.equal(second.body.version, "2");

	const outdatedWrite = await requestJson("PUT", "/_matrix/client/v3/room_keys/keys?version=1", {
		token: session.accessToken,
		body: {
			rooms: {}
		}
	});
	assertError(outdatedWrite, 403, "M_WRONG_ROOM_KEYS_VERSION");
	assert.equal(outdatedWrite.body.current_version, "2");

	const outdatedDelete = await requestJson("DELETE", "/_matrix/client/v3/room_keys/version/1", {
		token: session.accessToken
	});
	assertError(outdatedDelete, 400, "M_INVALID_PARAM");

	const deleted = await requestJson("DELETE", "/_matrix/client/v3/room_keys/version/2", {
		token: session.accessToken
	});
	assert.equal(deleted.status, 200);

	// Deleting the newest backup falls back to the previous remaining version.
	const fallback = await requestJson("GET", "/_matrix/client/v3/room_keys/version", {
		token: session.accessToken
	});
	assert.equal(fallback.status, 200);
	assert.equal(fallback.body.version, "1");

	const deletedLast = await requestJson("DELETE", "/_matrix/client/v3/room_keys/version/1", {
		token: session.accessToken
	});
	assert.equal(deletedLast.status, 200);

	const gone = await requestJson("GET", "/_matrix/client/v3/room_keys/version", {
		token: session.accessToken
	});
	assertError(gone, 404, "M_NOT_FOUND");
});

test("to-device messages are delivered once and deduplicated by transaction", async () => {
	const sender = await registerUser("todevice-sender");
	const receiver = await registerUser("todevice-receiver");

	const send = await requestJson("PUT", "/_matrix/client/v3/sendToDevice/m.room.encrypted/to-device-1", {
		token: sender.accessToken,
		body: {
			messages: {
				[receiver.userId]: {
					[receiver.deviceId]: {
						algorithm: "m.olm.v1.curve25519-aes-sha2",
						ciphertext: {
							"curve25519:KEY": {
								type: 0,
								body: "ciphertext"
							}
						}
					}
				}
			}
		}
	});
	assert.equal(send.status, 200);
	assert.deepEqual(send.body, {});

	const synced = await sync(receiver);
	const toDevice = synced.to_device.events;
	assert.equal(toDevice.length, 1);
	assert.equal(toDevice[0].type, "m.room.encrypted");
	assert.equal(toDevice[0].sender, sender.userId);

	const afterSync = await sync(receiver, `?since=${synced.next_batch}`);
	assert.deepEqual(afterSync.to_device.events, []);

	const replay = await requestJson("PUT", "/_matrix/client/v3/sendToDevice/m.room.encrypted/to-device-1", {
		token: sender.accessToken,
		body: {
			messages: {
				[receiver.userId]: {
					[receiver.deviceId]: {
						body: "should be ignored"
					}
				}
			}
		}
	});
	assert.equal(replay.status, 200);

	const afterReplay = await sync(receiver);
	assert.deepEqual(afterReplay.to_device.events, []);

	const wildcard = await requestJson("PUT", "/_matrix/client/v3/sendToDevice/m.room_key_request/to-device-2", {
		token: sender.accessToken,
		body: {
			messages: {
				[receiver.userId]: {
					"*": {
						action: "request"
					}
				}
			}
		}
	});
	assert.equal(wildcard.status, 200);

	const wildcardSync = await sync(receiver, `?since=${afterReplay.next_batch}`);
	assert.equal(wildcardSync.to_device.events.length, 1);
	assert.equal(wildcardSync.to_device.events[0].type, "m.room_key_request");

	const missingMessages = await requestJson("PUT", "/_matrix/client/v3/sendToDevice/m.room.encrypted/to-device-3", {
		token: sender.accessToken,
		body: {}
	});
	assertError(missingMessages, 400, "M_BAD_JSON");

	const invalidUser = await requestJson("PUT", "/_matrix/client/v3/sendToDevice/m.room.encrypted/to-device-4", {
		token: sender.accessToken,
		body: {
			messages: {
				"not-a-user": {
					DEVICE: {}
				}
			}
		}
	});
	assertError(invalidUser, 400, "M_INVALID_PARAM");
});
