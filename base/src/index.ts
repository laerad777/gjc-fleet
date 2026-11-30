export { FleetStore } from "./store";
import { Fleet } from "./fleet";
import type { TaskInput } from "./contracts";
import type { AdmissionPolicy, ResourceSample } from "./admission";
import { digest } from "./core";
import { preflightPlacement, type PreflightOptions } from "./placement-preflight";

/** Public asynchronous admission: readiness never substitutes for resource reservation. */
export async function submitPlacement(
	fleet: Fleet,
	input: TaskInput,
	resources: { samples: ReadonlyMap<string, ResourceSample>; policy?: AdmissionPolicy },
	options: PreflightOptions = {},
) {
	const store = fleet.store;
	const report = await preflightPlacement(input, store.nodes(), store.tasks(), {
		...resources, held: store.heldCharges(), now: Date.now(),
	}, options);
	if (digest(input) !== report.inputDigest ||
		digest(Object.fromEntries(store.nodes().map(node => [node.id, digest(node)]))) !== digest(report.nodeDigests))
		throw new Error("placement_changed_during_preflight");
	const ready = new Set(report.nodes.filter(node => node.ready).map(node => node.nodeId));
	const samples = new Map([...resources.samples].filter(([id]) => ready.has(id)));
	return { report, task: fleet.submit(input, { samples, policy: resources.policy }) };
}
export { preflightPlacement, probePlacementSource, reservePlacement } from "./placement-preflight";
export type { PreflightOptions, PlacementReport, NodeReadiness, ReadinessCheck, PlacementStore } from "./placement-preflight";
export { ClawhipControl, controlBinding, validateControlCommand, clawhipControlCli } from "./clawhip-control";
export type { ControlBinding, ControlCommand, ControlPolicy, ControlExecutor, ControlReceipt } from "./clawhip-control";
export { Fleet, validateResult } from "./fleet";
export { SDK_UI_APPROVAL_CONTRACT } from "./approval";
export { SdkUiApprovalBackend } from "./sdk-ui";
export type {
	SdkUiAttachment,
	SdkUiDispatchContext,
	SdkUiRouter,
	SdkUiRouterOptions,
	SdkUiApprovalOptions,
} from "./sdk-ui";
export { getDashboardState, renderDashboardHtml, startDashboardServer } from "./dashboard";
export type {
	ApprovalContract,
	ApprovalSessionContext,
	NativeUiQuestionAuthority,
	NativeWorkflowQuestion,
	ApprovalConsumption,
	ApprovalDiscovery,
	ApprovalAnswerDispatch,
	TaskApprovalChannel,
	TaskApprovalBackend,
	FleetOptions,
} from "./approval";
export {
	FleetError,
	canonicalJson,
	digest,
	observationDigest,
	selectNode,
	validateNode,
	validateTaskInput,
} from "./core";
export { StdioRpc, TransportError } from "./rpc";
export {
	discoverOrdinary,
	answerOrdinary,
	ordinaryContractEvidence,
} from "./ordinary";
export type {
	OrdinaryBinding,
	OrdinaryCandidate,
	OrdinaryDiscovery,
	OrdinaryTransport,
} from "./ordinary";
export {
	previewInput,
	authorizeInput,
	validateInputPackage,
	importRepository,
	applyInput,
} from "./inputs";
export type { InputPackage } from "./inputs";
export {
	prepareWorkspace,
	collectResult,
	testWorkspace,
	safeRelative,
	excluded,
	readOwnedFile,
} from "./workspace";
export type * from "./contracts";
export type {
	WorkspaceIdentity,
	ResultManifest,
	TestEvidence,
} from "./workspace";
