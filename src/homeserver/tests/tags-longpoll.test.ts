import assert from "node:assert/strict";
import { after, test } from "node:test";

import {
	closeHomeserver,
	createRoom,
	registerUser,
	requestJson,
	sync,
	type JsonObject
} from "./helpers.ts";

after(closeHomeserver);

const sectionTag = "element.io.section.0f38d7ac-4c6d-4c1a-ae4b-df043c5ba246";
const delay = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds));

test("classic sync long-poll wakes when a room tag changes", async () => {
	const creator = await registerUser("tag-longpoll-classic");
	const roomId = await createRoom(creator, {
		name: "Tag long-poll classic"
	});

	const initial = await sync(creator);

	const started = Date.now();
	const poll = sync(creator, `?since=${initial.next_batch}&timeout=8000`);
	await delay(400);

	const tag = await requestJson("PUT", `/_matrix/client/v3/user/${encodeURIComponent(creator.userId)}/rooms/${encodeURIComponent(roomId)}/tags/${encodeURIComponent(sectionTag)}`, {
		token: creator.accessToken,
		body: {}
	});
	assert.equal(tag.status, 200);

	const woken = await poll;
	assert.ok(Date.now() - started < 7000, "long-poll returned before its timeout");
	assert.deepEqual((woken.rooms.join[roomId].account_data.events as any[]).filter((event: any) => event.type === "m.tag"), [{
		type: "m.tag",
		content: {
			tags: {
				[sectionTag]: {}
			}
		}
	}]);
});

test("sliding sync long-poll wakes when a room tag changes", async () => {
	const creator = await registerUser("tag-longpoll-sliding");
	const roomId = await createRoom(creator, {
		name: "Tag long-poll sliding"
	});

	const sliding = async (body: JsonObject): Promise<JsonObject> => {
		const result = await requestJson("POST", "/_matrix/client/v4/sync", {
			token: creator.accessToken,
			body
		});
		assert.equal(result.status, 200);
		return result.body;
	};
	const body = (pos?: string, timeout = 0): JsonObject => ({
		conn_id: "tag-longpoll-main",
		timeout,
		...(pos !== undefined ? { pos } : {}),
		lists: {
			all: {
				range: [0, 19],
				timeline_limit: 1,
				required_state: {
					include: [{}]
				}
			}
		},
		extensions: {
			account_data: {
				enabled: true,
				lists: ["all"]
			}
		}
	});

	const initial = await sliding(body());

	const started = Date.now();
	const poll = sliding(body(initial.pos as string, 8000));
	await delay(400);

	const tag = await requestJson("PUT", `/_matrix/client/v3/user/${encodeURIComponent(creator.userId)}/rooms/${encodeURIComponent(roomId)}/tags/${encodeURIComponent(sectionTag)}`, {
		token: creator.accessToken,
		body: {}
	});
	assert.equal(tag.status, 200);

	const woken = await poll;
	assert.ok(Date.now() - started < 7000, "long-poll returned before its timeout");
	assert.deepEqual((woken.extensions!.account_data.rooms[roomId] as any[]).filter((event: any) => event.type === "m.tag"), [{
		type: "m.tag",
		content: {
			tags: {
				[sectionTag]: {}
			}
		}
	}]);
});
