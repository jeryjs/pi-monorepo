// =============================================================================
// router-provider.ts — fixture virtual models for pi-keyrouter's router tests
// =============================================================================
//
// Registered with `-e` alongside the extension under test. A virtual model is a
// selectable catalog entry (`ctx.model` names it) that routes each request to a
// physical models.json provider; assistant messages record that physical
// provider. That gap is what keyrouter must bridge: strategy/quota decisions
// target the physical pool, while response hooks carry no provider at all.
//
//   auto      -> krtest/fake-gpt          (one pool behind the router)
//   auto-alt  -> kralt/fake-gpt           (a second virtual model for Map tests)
//   two-pool  -> alternates krtest/kralt   (one router that can reach two pools)
//
// The alternating router keeps a turn counter in pi's router state so two
// prompts with one request each answer from different managed pools.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function routerFixtureProvider(pi: ExtensionAPI): void {
	pi.registerVirtualModel({
		provider: "krvirtual",
		id: "auto",
		name: "KR Virtual (krtest)",
		thinkingLevels: ["off"],
		route(_request, ctx) {
			const model = ctx.modelRegistry.find("krtest", "fake-gpt");
			if (!model) throw new Error("router fixture: krtest/fake-gpt is not registered");
			return { model, thinkingLevel: "off" };
		},
	});

	pi.registerVirtualModel({
		provider: "krvirtual",
		id: "auto-alt",
		name: "KR Virtual (kralt)",
		thinkingLevels: ["off"],
		route(_request, ctx) {
			const model = ctx.modelRegistry.find("kralt", "fake-gpt");
			if (!model) throw new Error("router fixture: kralt/fake-gpt is not registered");
			return { model, thinkingLevel: "off" };
		},
	});

	pi.registerVirtualModel<{ turn: number }>({
		provider: "krvirtual",
		id: "two-pool",
		name: "KR Virtual (alternating pools)",
		thinkingLevels: ["off"],
		route(request, ctx) {
			const turn = request.state?.turn ?? 0;
			const provider = turn % 2 === 0 ? "krtest" : "kralt";
			const model = ctx.modelRegistry.find(provider, "fake-gpt");
			if (!model) throw new Error(`router fixture: ${provider}/fake-gpt is not registered`);
			return { model, thinkingLevel: "off", state: { turn: turn + 1 } };
		},
	});
}
