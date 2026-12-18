import {
	ActionRowBuilder,
	ChannelType,
	MessageFlags,
	RESTJSONErrorCodes,
	StringSelectMenuBuilder,
	TextChannel,
	type ButtonInteraction,
	type CategoryChannel,
	type EmbedBuilder,
	type Client,
	type Guild,
	type Message,
	type RepliableInteraction,
	type ModalSubmitInteraction,
	type StringSelectMenuInteraction,
} from "discord.js";
import { isHoldemSpeed } from "@features/games/holdemTable.js";
import { gameRoomStore } from "@db/stores/gameRoomStore.js";
import { guildConfigStore } from "@db/stores/guildConfigStore.js";
import { errorEmbed } from "@utils/embedBuilder.js";
import { isGone } from "@utils/discordGone.js";
import { BOT_CONSTANTS } from "@base/constants/BOT_CONSTANTS.js";
import { MAX_SEATS as MONOPOLY_MAX_SEATS } from "@features/games/monopolyBoard.js";
import { MAX_SEATS as BLACKJACK_MAX_SEATS, sharedTableSeatsOf } from "@features/games/blackjackHandler.js";
import { checkGameRoomAccess, gameRoomUpgradeEmbed } from "@features/entitlements/gameRoomAccess.js";
import {
	RoomProvisioner,
	checkRoomAdmission,
	describeRoomOpenFailure,
	resolveRoomSeats,
	seedRoom,
} from "./RoomProvisioner.js";
import {
	describeSoloOpenFailure,
	openSoloRoom,
	readPrivateQuotaStatus,
	soloLuckSlugFor,
	type SoloOpenResult,
	freeSeatsOf,
	playSoloRoundAtOpen,
	startBlackjackRoomBoard,
	startSoloBlackjackBoard,
	type SoloHost,
} from "./soloRooms.js";
import { resolveRoomChannel, roomTrail } from "./roomTrail.js";
import { roomLifecycle } from "./roomLifecycle.js";
import { rematchedResultEmbed, roomOpenerLogo, roomResultEmbed } from "./gameRoomsEmbeds.js";
import { gameRoomsCopy } from "./gameRoomsCopy.js";
import { GAME_ROOM_SELECT_PREFIX, confirmCustomId } from "./gameRoomActions.js";
import { isPickerPrefix, pickedValues, showPicker } from "./pickerModal.js";
import { buildInviteOptions, refilterInvitees } from "./invitePicker.js";
import {
	challengeBadge,
	openerCardEmbed,
	openerCardRows,
	isCooperativeGame,
	isDeroPlayable,
	type DraftSettingAction,
} from "./challengeBoardEmbeds.js";
import { isBlackjackRoomGame, isBuyInGame, isSoloLuckGame, isSoloRematchGame, refereeOn, type GameSlug, type RoomVisibility } from "./roomTypes.js";
import { effectiveSpectatorMode } from "./roomPermissions.js";
import { seatRangeOf, seatsFit } from "./seatRange.js";
import { cardStateFor, challengeCardLink, editOpenerCard, readChallengeChannelIds, refreshCard, resolveChallengesChannel, tableCardState, type ChallengeChannelIds } from "./challengeCard.js";
import { isSharedBlackjackTable } from "./chipMatch.js";
import { asChallengeReach, isWithinReach, readChallengeReach } from "./challengeReach.js";
import { isKicked, judgeJoin } from "./joinGate.js";
import { hasConfirmedAge, replyWithAgeGate } from "@features/age-gate/ageGateRules.js";
import {
	buyInModal,
	chargeJoiner,
	chargeSeats,
	draftBuyInOf,
	isChipDraft,
	isValidDraftBuyIn,
	playsForChips,
	refundAllJoiners,
	refundJoiners,
	refundOpenedSeats,
	refundSeatsDirectly,
	seatsAtStart,
	settleDraftBuyIns,
	stakeBoundsOf,
	submittedBuyIn,
	type PaidSeats,
} from "./holdemDraftBuyIn.js";
import { isPotGame } from "./chipPot.js";
import {
	bandOfMatch,
	botCountOfMatch,
	buildSettingsModal,
	defaultSettings,
	isCasualMatch,
	isSettingsGame,
	joinOfRoom,
	matchOfRoom,
	readSettingsAnswers,
	settingFieldsFor,
	settingsModalFields,
	settingsOfRoom,
	type ChallengeSettings,
	type JoinChoice,
	type SettingField,
	type SettingsContext,
	type SettingsGame,
	type SettingsMode,
} from "./challengeSettings.js";
import { applyApproval, applyRatingBand, applySpectatorMode } from "./hostControls.js";
import { bringDeroToCard, releaseCard } from "./cardVoice.js";
import { announceChallengers } from "./roomAnnouncer.js";
import { beginStartCountdown, isCountingDown } from "./startCountdown.js";
import { parseChipAmount, takeChips } from "@features/economy/chipWallet.js";
import { isRatedGame } from "@features/ratings/ratingEngine.js";
import type { SoloLuckGame } from "@features/games/soloLuck.js";
import { consentPrompt, isGuildBanned, isUserBanned, readNetworkGuild } from "./networkRules.js";
import { hasNetworkConsent } from "./networkConsent.js";
import { scheduleNetworkBoardRefresh } from "./networkBoard.js";
import { networkBanStore } from "@db/stores/networkBanStore.js";
import { rokCommanderCopy } from "@base/copy/packs/rok-commander.pack.js";
import { botSeatIdsFor, botsAllowedIn, casualBotSeats, maxBotSeats, takesBots } from "./botSeat.js";
import { adminLog } from "@features/setup/adminLog.js";
import type { IGameRoom } from "@db/models/GameRoom.js";
import { answerInChannel, beginChannelAnswer, type PendingChannelAnswer } from "@utils/answerInChannel.js";
import {
	acknowledgeConfirm,
	acknowledgeTextModal,
	confirmFallback,
	showConfirm,
	showEmbedNotice,
	showModalOrReply,
	showNotice,
	showPendingNotice,
	type ConfirmInteraction,
	type ModalOpeningInteraction,
} from "@utils/textModal.js";

// The host controls' words are shared by every pack (2026-10 item 244 Phase 4), so
// the default pack is the right one for every guild.
const hostWords = rokCommanderCopy.arcadeHostControls;
// The network words (2026-10 item 244 Phase 5b), shared by every pack for the same reason.
const networkWords = rokCommanderCopy.arcadeNetwork;

// ── challengeBoard ───────────────────────────────────────────────────
// What:  the challenge flow: start a challenge from its creation modal, whose choices land
//        on the draft through the card's own choice functions (2026-10 item 263 Phase 2a),
//        post its card already configured (in ⚔️challenges, or in 🏆rated-challenges for a
//        rated game's rated match), gather the people who want in, then hand the result to
//        RoomProvisioner. Nothing is played on a card: every match, a round against Dero
//        included, plays in a room (Arcade 1).
// Who:   the board's own buttons, the 🎉party-games and 🕹️games table starts, and the
//        /mini-game subcommands that post a card, which route here rather than keeping a
//        second way to start a match.
// When:  from the first press to the moment the room's channel exists.
// Where: the draft GameRoom row IS the state. Nothing about a challenge lives in
//        memory, which is what makes a challenge survive the Railway deploy that
//        would have killed the old in-memory challengeFlow mid-handshake. The Rematch
//        button lives here too, but never touches the board: a rematch plays on in the
//        finished room's own channel (see its section at the end).
// How:   ONE card, edited in place at every step, and ONE pool mechanism for both
//        visibilities. See the pool note below; it is the decision that keeps this
//        file from being two parallel flows.

// ── the pool, and why one mechanism serves both visibilities ──
// A draft's `spectatorIds` holds everyone who is in, whichever way they got there:
// the members an invite-only host picked, or the members who pressed Join on an
// open-to-all card. At start the host promotes exactly ONE of them into `playerIds`
// and every other stays put, already in the right field.
//
// The alternative (a separate "invited" array, or an "accepted" array) would mean two
// code paths, two truncation rules and two ways to be wrong about who can see the
// room. This way the permission matrix receives the same two arrays no matter how the
// challenge was assembled.

/**
 * Re-render a draft's card from its row, for the host controls (hostControls.ts) that
 * change a draft without going through this file's own handlers. Only ever called
 * after the visibility step, which is the only step that offers those controls.
 */
export async function refreshDraftCard(guild: Guild, room: IGameRoom): Promise<void> {
	await refreshCard(guild, room, cardStateFor(room, { visibility: room.visibility, pool: room.spectatorIds ?? [] }));
}

// ── a card choice, applied ────────────────────────────────────────────
/**
 * What one of the card's choice functions did to a draft: the row it wrote, or why it
 * refused (the caller says it: a notice for a press, a note on the card for the creation
 * modal). `needsConsent` marks the network refusal that the network notice answers.
 */
export type DraftChoice = { ok: true; room: IGameRoom } | { ok: false; refusal: string; needsConsent?: boolean };

/** Who makes a draft choice: a card's button, or the creation modal's or Edit settings' Submit (or its fallback button). */
type HostPress = ButtonInteraction | ModalSubmitInteraction;

// ── start a challenge (2026-10 item 263 Phase 2a, R3-13) ──────────────
// Every start (the board's per game buttons, the 🎉party-games Host table buttons, the
// 🕹️games Blackjack table, and the slash commands that post a card) opens ONE creation
// modal with that game's settings (challengeSettings.ts) as its first answer, and the card
// posts on its Submit already configured, at its gather step. The modal replaced the start
// confirm of 2026-10 item 257 and the card's own first step.

// The press's context from the one GuildConfig read it makes: the reach and the bot switch
// decide the modal's options, and whether 🏆rated-challenges exists decides its title.
function settingsContextOf(game: SettingsGame, config: unknown): SettingsContext {
	const stored = (config ?? {}) as { challengeReach?: unknown; botOpponentsEnabled?: boolean | null; arcadeRatedChallengesChannelId?: string | null };
	return {
		game,
		reach: asChallengeReach(stored.challengeReach),
		botsAllowed: botsAllowedIn(stored),
		hasRatedChannel: Boolean(stored.arcadeRatedChallengesChannelId),
	};
}

/**
 * A per game start: the creation modal, posted nowhere until its Submit (confirmChallengeDraft).
 * A host whose slot holds a draft gets the same modal with a line saying Submit closes that
 * draft first, its card linked (R3-9: one Submit frees the slot and posts the new card); a host
 * whose match is in play is told where it is, and nothing opens. Writes nothing.
 *
 * ⚠️ THE THREE SECOND WINDOW (risk R4). A modal must be the first answer inside Discord's three
 * seconds, so the press makes only the two reads the modal needs, IN PARALLEL: the host's open
 * room and the GuildConfig row, which answers the reach, the bot switch and the rated channel at
 * once. Nothing renders and nothing else is fetched before showModal.
 *
 * ⚠️ THE AGE GATE RUNS FIRST (2026-11 item 302), before even the guild check: this is the one
 * door every "new table" picker and every Host a game button posts through (gameRoomHandlers,
 * arcadeHost's blackjack table, partyGames, miniGameInChallenges), so gating it here covers a
 * DM invoked command the same way as a guild one. No draft, modal, or card on a false result.
 */
export async function offerChallengeDraft(interaction: ModalOpeningInteraction, game: GameSlug): Promise<void> {
	if (!(await hasConfirmedAge(interaction.user.id))) {
		await replyWithAgeGate(interaction);
		return;
	}
	const guildId = interaction.guildId;
	if (!guildId) {
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [gameRoomsCopy.errors.outsideGuild] });
		return;
	}
	if (!isSettingsGame(game)) {
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [gameRoomsCopy.errors.controlRetired] });
		return;
	}
	const [existing, config] = await Promise.all([gameRoomStore.findOpenByHost(guildId, interaction.user.id), guildConfigStore.findByGuildId(guildId)]);
	if (existing && existing.status !== "draft") {
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [gameRoomsCopy.confirms.matchInPlay(existing.channelId ?? null)] });
		return;
	}
	const context = settingsContextOf(game, config);
	const notice = existing ? gameRoomsCopy.confirms.replaceDraft(challengeCardLink(channelIdsOf(config), existing)) : null;
	// The Submit carries the held draft's roomId, so it closes that draft and no other.
	const confirmId = confirmCustomId("newok", game, existing?.roomId);
	const { modal } = buildSettingsModal(context, { customId: confirmId, mode: { kind: "create" }, values: defaultSettings(context), notice });
	// When Discord refuses the modal, the start falls back to the confirm button it always had,
	// which posts the card at the default settings for Edit settings to change.
	await showModalOrReply(interaction, modal, () =>
		confirmFallback({ title: gameRoomsCopy.notices.challenge, sections: [notice ?? gameRoomsCopy.confirms.newChallenge(game)], confirmId })
	);
}

const channelIdsOf = (config: unknown): ChallengeChannelIds => (config ?? {}) as ChallengeChannelIds;

/**
 * The one room per host refusal with its fix, for a start that opens a room rather than a card
 * (arcadeHost's solo starts, 2026-10 item 263 R3-9): at the press, a held draft is offered to
 * close through a confirm whose Submit (`confirmId`) closes it and then opens the room, and a
 * held running room is never touched: the notice names it, linked, to finish or archive there.
 * Answers true when the slot was held (the press is answered), false when it is free. Makes the
 * same two parallel reads as a challenge start, inside Discord's three seconds.
 */
export async function offerToFreeSlot(interaction: ModalOpeningInteraction, confirmIdFor: (roomId: string) => string): Promise<boolean> {
	const guildId = interaction.guildId;
	if (!guildId) return false;
	const [existing, config] = await Promise.all([gameRoomStore.findOpenByHost(guildId, interaction.user.id), guildConfigStore.findByGuildId(guildId)]);
	if (!existing) return false;
	if (existing.status !== "draft") {
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [gameRoomsCopy.confirms.matchInPlay(existing.channelId ?? null)] });
		return true;
	}
	await showConfirm(interaction, {
		title: gameRoomsCopy.notices.challenge,
		sections: [gameRoomsCopy.confirms.replaceDraft(challengeCardLink(channelIdsOf(config), existing))],
		confirmId: confirmIdFor(existing.roomId),
	});
	return true;
}

/**
 * Close the draft a replace confirm named, while it is still a draft of this host's, so a
 * confirm left open while that draft started never touches the live match. The same close
 * Call it off makes (closeDraft). Answers whether it closed.
 */
export async function closeHeldDraft(guild: Guild, roomId: string, hostId: string): Promise<boolean> {
	const open = await gameRoomStore.findByRoomId(guild.id, roomId);
	if (!open || open.status !== "draft" || open.hostId !== hostId) return false;
	return closeDraft(guild, open);
}

/**
 * The creation modal's Submit (or the fallback's confirm button, which carries no fields and
 * so posts the defaults): close the held draft it named, then either play Dero (a luck game's
 * Who you play: Dero, through the card's own Play Dero path, posting no card) or post the card
 * with every choice applied. Acknowledged quietly before the slow work and followed by no
 * private line (R3-6): the card in its channel is the answer.
 */
export async function confirmChallengeDraft(interaction: ConfirmInteraction, game: GameSlug, replaceRoomId: string | null): Promise<void> {
	const guild = interaction.guild;
	if (!guild) {
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [gameRoomsCopy.errors.outsideGuild] });
		return;
	}
	if (!isSettingsGame(game)) {
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [gameRoomsCopy.errors.controlRetired] });
		return;
	}
	const context = settingsContextOf(game, await guildConfigStore.findByGuildId(guild.id));
	// The fields the press showed: the held draft's line took a slot when there was one.
	const fields = settingsModalFields(game, CREATE_MODE, replaceRoomId !== null);
	const wanted = interaction.isModalSubmit() ? readSettingsAnswers(interaction, context, fields, defaultSettings(context)) : defaultSettings(context);

	if (replaceRoomId) await closeHeldDraft(guild, replaceRoomId, interaction.user.id);

	if (wanted.opponent === "dero" && isDeroPlayable(game)) {
		await playDeroRound(interaction, guild, game);
		return;
	}

	await acknowledgeConfirm(interaction);
	const opened = await openChallengeDraft(guild, interaction.user.id, game, {
		wantsCasual: isCasualMatch(wanted.match),
		configure: (room) => applySettings(interaction, room, wanted, fields, CREATE_MODE),
	});
	// Every refusal here is a race: the press already found the slot free and the game valid,
	// so what is left (a slot taken since, a missing arcade, the paid plan, a failed post) is
	// read only now, after the acknowledgement, and answers privately.
	if (!opened.ok) await showRefusalNotice(interaction, draftRefusalReply(opened));
}

const CREATE_MODE: SettingsMode = { kind: "create" };

/** Why a challenge card could not be posted, for the press or the scheduled open to explain. */
export type DraftOpenFailure =
	| { ok: false; reason: "noAccess"; upgradeUrl?: string }
	| { ok: false; reason: "alreadyHosting"; channelId: string | null }
	| { ok: false; reason: "noChannel" }
	| { ok: false; reason: "failed" };

export type DraftOpenResult = { ok: true; room: IGameRoom; channel: TextChannel; card: Message } | DraftOpenFailure;

// A refusal is a line of text or one text only embed, and either answers as a notice;
// showEmbedNotice keeps the upgrade embed a private reply should it ever carry fields.
async function showRefusalNotice(interaction: RepliableInteraction, refusal: { content: string } | { embeds: EmbedBuilder[] }): Promise<void> {
	if ("content" in refusal) {
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [refusal.content] });
		return;
	}
	const [embed] = refusal.embeds;
	if (embed) await showEmbedNotice(interaction, embed);
}

// The private answer to a press the opener refused, the same words the press always had.
function draftRefusalReply(failure: DraftOpenFailure): { content: string } | { embeds: EmbedBuilder[] } {
	if (failure.reason === "noAccess") return { embeds: [gameRoomUpgradeEmbed(failure.upgradeUrl)] };
	if (failure.reason === "alreadyHosting") return { content: gameRoomsCopy.errors.alreadyHosting(failure.channelId) };
	// A missing arcade category is a state an admin can fix, not a failure, so it opens under
	// the challenge title rather than the error embed's (2026-10 item 263 R3-12).
	if (failure.reason === "noChannel") return { content: gameRoomsCopy.errors.noArcadeCategory };
	return { embeds: [errorEmbed(gameRoomsCopy.errors.createFailed)] };
}

/** How a new draft is set up before its card posts: the creation modal's choices, or Open to all for a scheduled party game. */
export interface DraftOpenOptions {
	// Starts the card Open to all where the server's reach allows it (a scheduled party game,
	// whose host may not be at the keyboard when its time comes), Invite only where it does not.
	openToAll?: boolean;
	// Whether the host asked for a casual match, which decides the channel checked before the
	// row exists; the channel the card posts in follows what the match became.
	wantsCasual?: boolean;
	// Applies the creation modal's choices to the new row before its card exists, answering the
	// row the card is drawn from (applySettings).
	configure?: (room: IGameRoom) => Promise<IGameRoom>;
}

/**
 * Post one challenge card for `hostId` and create its draft row: the one opener behind a
 * member's creation modal (confirmChallengeDraft) and a scheduled party game Dero opens by
 * itself at its time (partyGamesOpen, 2026-10 item 254, Arcade 4), so the two cannot drift into
 * different rules about who may host what. It answers nobody; the caller says why.
 *
 * The card posts at its gather step, already configured (2026-10 item 263 Phase 2a): the
 * creation modal's choices land on the row first, through the card's own choice functions, and
 * the channel follows the game and the match the row ends up with (owner decision 8).
 */
export async function openChallengeDraft(guild: Guild, hostId: string, game: GameSlug, options: DraftOpenOptions = {}): Promise<DraftOpenResult> {
	const guildId = guild.id;
	// The paid-tier seam. Fails OPEN by design (see gameRoomAccess), and costs nothing
	// at all while ENFORCE_GAME_ROOM_TIER is unset, which is production today.
	const access = await checkGameRoomAccess(guildId, hostId);
	if (!access.allowed) return { ok: false, reason: "noAccess", upgradeUrl: access.upgradeUrl };

	// F11's friendly half, checked before anything is posted publicly. The partial
	// unique index would throw on the insert below; this turns that into a jump link.
	const existing = await gameRoomStore.findOpenByHost(guildId, hostId);
	if (existing) return { ok: false, reason: "alreadyHosting", channelId: existing.channelId ?? null };

	// Checked before the row exists, for the match the host asked for, so a server with no
	// challenge channel never gets a draft (or a bot.slot line) for a card that cannot post.
	const wantsCasual = options.wantsCasual ?? false;
	const askedChannel = await resolveChallengesChannel(guild, game, wantsCasual);
	if (!askedChannel) return { ok: false, reason: "noChannel" };

	// One read answers whether this draft takes Dero bots (2026-10 item 250 Phase 5: a game a bot
	// can play, in a server that lets hosts add bots) and how far its challenge may reach.
	const config = await guildConfigStore.findByGuildId(guildId);
	const botsOffered = takesBots(game) && botsAllowedIn(config);
	const reach = asChallengeReach((config as { challengeReach?: unknown } | null)?.challengeReach);
	const startsOpen = Boolean(options.openToAll) && isWithinReach(reach, "public");

	let created: IGameRoom;
	try {
		created = await gameRoomStore.create({
			guildId,
			game,
			hostId,
			visibility: startsOpen ? "public" : "invite",
			botsOffered,
		});
	} catch (error) {
		// Almost certainly the unique index catching a double click that outran the
		// findOpenByHost above. The honest answer is the same as the friendly one.
		console.error("[game-rooms] draft create failed", { guildId, error });
		return { ok: false, reason: "alreadyHosting", channelId: null };
	}

	const room = options.configure ? await options.configure(created) : created;
	// A casual choice the card's rules refused leaves a rated match, which posts where rated
	// matches do; the match is fixed from here, so the card never moves.
	const channel = (room.casual ?? false) === wantsCasual ? askedChannel : await resolveChallengesChannel(guild, game, room.casual ?? false);
	if (!channel) {
		await gameRoomStore.markArchived(guildId, room.roomId);
		return { ok: false, reason: "noChannel" };
	}

	const state = cardStateFor(room, { visibility: room.visibility, pool: room.spectatorIds ?? [] });
	const logo = roomOpenerLogo(game);
	const card = await channel
		.send({
			embeds: [openerCardEmbed(state, undefined, logo?.ref)],
			components: openerCardRows(room.roomId, state),
			files: logo ? [logo.attachment] : [],
			// A scheduled card names its host, and a card must never ping them.
			allowedMentions: { parse: [] },
		})
		.catch(() => null);

	if (!card) {
		// The row exists and its card does not, so the host would hold a room slot they
		// can never see or cancel. Roll the draft back rather than stranding them.
		await gameRoomStore.markArchived(guildId, room.roomId);
		return { ok: false, reason: "failed" };
	}

	await gameRoomStore.update(guildId, room.roomId, { boardMessageId: card.id });
	// The card went up as text so a press is answered inside Discord's three second
	// window; its picture follows in a second edit once it has drawn.
	void editOpenerCard(guild, room.roomId, card, state);
	// Dero voice on asks for Dero now, into the host's call or the Arcade Lounge (2026-10 item
	// 267 decision 11). Fire and forget once the card is up: a failed join never fails the card.
	void bringDeroToCard(guild, room, channel.id);
	return { ok: true, room, channel, card };
}

// ── the settings, applied (owner decision 3: fold, never fork) ────────
// What:  a creation or Edit settings Submit's choices, written onto the draft by calling the
//        SAME function each card control calls, in the order a host pressing them would: who
//        can join (the visibility or the network, then approval), the match (Rated or Casual,
//        its Dero bots through Play vs bots' one write, then the band), Hold'em's buy in, Dero
//        voice and the auctions, and who may watch last, since a network table refuses it.
// Why:   one path onto the row per setting. A second writer here would be a second set of
//        rules about the reach, the network, consent, bots and the chip ledger to keep in step.
// How:   a choice that equals the row is skipped, so an edit writes only what changed. A choice
//        the card's own rules refuse is not applied; its refusal becomes a note on the card under
//        the settings line (settingsNotes), with the one fallback the card itself implies: a
//        refused network table opens to all, the nearest choice within the reach.
async function applySettings(interaction: HostPress, room: IGameRoom, wanted: ChallengeSettings, fields: readonly SettingField[], mode: SettingsMode): Promise<IGameRoom> {
	const words = gameRoomsCopy.creation;
	const names = words.settingNames;
	const notes: string[] = [];
	let current = room;
	const take = (choice: DraftChoice, setting: string): void => {
		if (choice.ok) current = choice.room;
		else notes.push(words.notApplied(setting, choice.refusal));
	};

	// ① Who can join: the visibility the old first step chose, then the approval toggle.
	if (fields.includes("join") && joinOfRoom(current) !== wanted.join) {
		const visibility = VISIBILITY_OF_JOIN[wanted.join];
		if (visibilityChoiceOf(current) !== visibility) {
			const chosen = await applyVisibilityChoice(interaction, current, visibility);
			if (!chosen.ok && visibility === "network") {
				notes.push(words.notApplied(names.network, chosen.refusal));
				// The network notice is the card's own answer to a host who never accepted it.
				if (chosen.needsConsent) await answerInChannel(interaction, "here", consentPrompt({ kind: "again" }));
				if (current.visibility !== "public") take(await applyVisibilityChoice(interaction, current, "public"), names.join);
			} else take(chosen, names.join);
		}
		const approve = wanted.join === "approve";
		if (current.visibility === "public" && (current.requireApproval ?? false) !== approve) take(await applyApproval(current, approve ? "on" : "off"), names.join);
	}

	// ② The match, fixed at creation: Rated or Casual (with the host's own Dero bot count,
	// 2026-10 item 267 decision 9), then the band of a rated match.
	const wantedBots = botCountOfMatch(wanted.match);
	if (fields.includes("match") && matchOfRoom(current) !== wanted.match) {
		if (wantedBots > 0) take(await applyCasualChoice(interaction, current, "on", wantedBots), names.casualBots);
		else if (wanted.match === "casual") take(await applyCasualChoice(interaction, current, CASUAL_WITHOUT_BOTS), names.match);
		else {
			if (current.casual) take(await applyCasualChoice(interaction, current, "off"), names.match);
			const band = bandOfMatch(wanted.match);
			if (band && (current.ratingBand ?? "any") !== band) take(await applyRatingBand(current, band), names.band);
		}
	}

	// ③ Hold'em's buy in: an amount the buy in validation refuses leaves the one in force, and
	// the note says which (Edit settings can fix it before anybody joins).
	if (fields.includes("buyIn")) {
		const amount = wantedBuyIn(wanted.buyIn, current.holdemBuyIn ?? null);
		if (amount !== undefined) {
			const chosen = await applyDraftBuyIn(current, amount);
			if (chosen.ok) current = chosen.room;
			else notes.push(words.notApplied(names.buyIn, `${chosen.refusal} ${words.buyInKept(draftBuyInOf(current))}`));
		}
	}
	// ③ᵇ Battleship's wager (2026-10 item 276, D10), the same way: a refused wager leaves the one in force.
	if (fields.includes("wager")) {
		const chosen = await applyDraftWager(current, wanted.wager);
		if (chosen?.ok) current = chosen.room;
		else if (chosen) notes.push(words.notApplied(names.wager, `${chosen.refusal} ${words.wagerKept(current.holdemBuyIn ?? null)}`));
	}

	// ④ Dero voice and Monopoly's auctions. Dero voice is applied even when the held draft's
	// line took its field: the field opens on the game's default, which a new row already reads
	// as (refereeOn), so nothing is written unless the host chose otherwise.
	if (refereeOn(current) !== wanted.voice && (mode.kind === "create" || fields.includes("voice"))) {
		take(await applyDraftSetting(current, "referee", wanted.voice ? "on" : "off"), names.voice);
	}
	if (fields.includes("auctions") && (current.monopolyAuctions ?? false) !== wanted.auctions) take(await applyDraftSetting(current, "auctions", wanted.auctions ? "on" : "off"), names.auctions);
	if (fields.includes("speed") && settingsOfRoom(current).speed !== wanted.speed) take(await applyHoldemSpeed(current, wanted.speed), names.speed);

	// ⑤ Who may watch, last: a network table keeps its own spectators, so only a choice other
	// than the default it opens with is worth a note there.
	if (fields.includes("watch") && current.spectatorMode !== wanted.watch && !(current.network && wanted.watch === effectiveSpectatorMode("public", null))) {
		take(await applySpectatorMode(current, wanted.watch), names.watch);
	}

	// The notes replace the last Submit's, so a fixed choice stops being reported.
	if (notes.length > 0 || (current.settingsNotes ?? []).length > 0) {
		current = (await gameRoomStore.update(current.guildId, current.roomId, { settingsNotes: notes })) ?? current;
	}
	return current;
}

// Which of the card's old first step choices a row holds: the network, Open to all or Invite only.
type VisibilityChoice = "network" | "public" | "invite";
function visibilityChoiceOf(room: IGameRoom): VisibilityChoice {
	if (room.network) return "network";
	return room.visibility === "public" ? "public" : "invite";
}

// Who can join, as the old first step's choice it makes: approving is Open to all plus the toggle.
const VISIBILITY_OF_JOIN: Record<JoinChoice, VisibilityChoice> = { invite: "invite", public: "public", approve: "public", network: "network" };

/**
 * The buy in a Submit asks to set, or undefined for none: blank keeps the standard stack (and
 * takes a custom amount back to it on Edit settings), anything typed is read as chips, and null
 * stands for typed text that is no amount, which the buy in's own validation refuses with its
 * range. An amount already in force is no change.
 */
function wantedBuyIn(typed: string, current: number | null): number | null | undefined {
	const text = typed.trim();
	if (text === "") return current === null ? undefined : BOT_CONSTANTS.HOLDEM_STARTING_STACK;
	const amount = parseChipAmount(text);
	return amount !== null && amount === current ? undefined : amount;
}

// ── Edit settings (owner decision 7) ──────────────────────────────────
// The host reopens the creation modal prefilled with the draft's values. The match is fixed
// at creation and never offered; until the first joiner (nobody in the pool but the host and
// no buy in paid) every other field can change, after it only Who may watch, Referee and
// Table options. Host only, with no admin override (HOST_STRICT_ACTIONS).

/** Whether anybody joined the draft: someone in the pool, or a buy in paid on the card. */
const hasJoiner = (room: IGameRoom): boolean => (room.spectatorIds ?? []).length > 0 || (room.buyInPaidBy ?? []).length > 0;

/**
 * The card's Edit settings press: the settings modal prefilled with the draft's values. One
 * read before it opens (risk R4), the GuildConfig row its options depend on.
 */
export async function openSettingsEditor(interaction: ButtonInteraction, room: IGameRoom): Promise<void> {
	if (!isSettingsGame(room.game)) {
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [gameRoomsCopy.errors.controlRetired] });
		return;
	}
	const context = settingsContextOf(room.game, await guildConfigStore.findByGuildId(room.guildId));
	const { modal } = buildSettingsModal(context, { customId: confirmCustomId("editok", room.roomId), mode: { kind: "edit", hasJoiner: hasJoiner(room) }, values: settingsOfRoom(room) });
	await showModalOrReply(interaction, modal, () => ({ content: gameRoomsCopy.creation.editUnavailable, flags: MessageFlags.Ephemeral }));
}

/**
 * Edit settings' Submit, on the row gatePress read again (a draft started or closed since is
 * refused there as a race, and plays nothing). The fields are worked out again from that row,
 * so a joiner who arrived while the modal stood open locks what a joiner locks. Who you play:
 * Dero plays the card's own Play Dero; anything else is applied as the creation modal's is.
 */
export async function confirmSettingsEdit(interaction: ConfirmInteraction, room: IGameRoom): Promise<void> {
	const guild = interaction.guild;
	// Edit settings has no fallback button, so only a forged id arrives as a press: it acts on nothing.
	if (!guild || !interaction.isModalSubmit() || !isSettingsGame(room.game)) {
		await acknowledgeConfirm(interaction);
		return;
	}
	const context = settingsContextOf(room.game, await guildConfigStore.findByGuildId(room.guildId));
	const mode: SettingsMode = { kind: "edit", hasJoiner: hasJoiner(room) };
	const fields = settingFieldsFor(room.game, mode);
	const wanted = readSettingsAnswers(interaction, context, fields, settingsOfRoom(room));
	if (fields.includes("opponent") && wanted.opponent === "dero") {
		await playDero(interaction, room);
		return;
	}
	await acknowledgeConfirm(interaction);
	const updated = await applySettings(interaction, room, wanted, fields, mode);
	await refreshDraftCard(guild, updated);
}

// ── the draft's on or off settings ────────────────────────────────────
// The host decides at open whether a Monopoly lot a player passes on goes to auction
// (master plan Section 1) and whether Dero's voice is on for the match (every game since
// 2026-10 item 267, decision 10). Both live on the draft row, which the provisioner adopts,
// so each reaches the match without a second copy anywhere. One handler for both, keyed by
// the card action that carries it, so the toggles cannot drift into different rules. The
// voice action keeps the name "referee" because a card posted before the creation modal
// still carries referee toggle buttons with that action in their customId.
const DRAFT_SETTINGS = {
	auctions: { field: "monopolyAuctions", offeredFor: (game: GameSlug) => game === "monopoly" },
	referee: { field: "deroVoice", offeredFor: isSettingsGame },
} as const satisfies Record<DraftSettingAction, { field: keyof IGameRoom; offeredFor: (game: GameSlug) => boolean }>;

/**
 * Switch one on or off draft setting: the one write behind a card's auctions or referee toggle
 * and the creation modal's Auctions and Dero voice (2026-10 item 263 Phase 2a, item 267).
 */
export async function applyDraftSetting(room: IGameRoom, action: DraftSettingAction, choice: string): Promise<DraftChoice> {
	const setting = DRAFT_SETTINGS[action];
	// The arg is user input like the rest of a customId: anything but the two values a card
	// renders, or a setting this game's card never offers, is a retired or forged control.
	if (!setting.offeredFor(room.game) || (choice !== "on" && choice !== "off")) return { ok: false, refusal: gameRoomsCopy.errors.controlRetired };
	const patch: Partial<IGameRoom> = {};
	patch[setting.field] = choice === "on";
	return { ok: true, room: (await gameRoomStore.update(room.guildId, room.roomId, patch)) ?? room };
}

/**
 * Set a Hold'em draft's speed, Standard or Turbo (2026-12 item 493 Phase 4): the one write behind
 * Edit settings' Speed. Refused for any other game, for a value the field never offers, and once
 * anybody joined, because a joiner sat down at the speed the card showed them.
 */
export async function applyHoldemSpeed(room: IGameRoom, speed: string): Promise<DraftChoice> {
	if (room.game !== "holdem" || !isHoldemSpeed(speed)) return { ok: false, refusal: gameRoomsCopy.errors.controlRetired };
	if (hasJoiner(room)) return { ok: false, refusal: gameRoomsCopy.creation.fields.speed.locked };
	return { ok: true, room: (await gameRoomStore.update(room.guildId, room.roomId, { holdemSpeed: speed })) ?? room };
}

export async function chooseDraftSetting(interaction: ButtonInteraction, room: IGameRoom, action: DraftSettingAction, choice: string): Promise<void> {
	const applied = await applyDraftSetting(room, action, choice);
	if (!applied.ok) {
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [applied.refusal] });
		return;
	}
	await interaction.deferUpdate();
	await refreshCard(interaction.guild!, applied.room, cardStateFor(applied.room, { visibility: applied.room.visibility, pool: applied.room.spectatorIds ?? [] }));
}

// ── the visibility chooser ────────────────────────────────────────────
/**
 * Make a draft Invite only, Open to all, or open to the network: the one write behind the old
 * card's first step and the creation modal's Who can join (2026-10 item 263 Phase 2a).
 *
 * ⚠️ THE REACH CEILING, REFUSED AT THE CHOICE (2026-10 item 244 Phase 4). The modal leaves Open
 * to all out when the server is invite only, but a modal or card opened before the admin
 * changed the setting still offers it, and a hidden choice is a suggestion, not a gate.
 * checkRoomAdmission refuses the open again, for every other way in.
 */
export async function applyVisibilityChoice(interaction: HostPress, room: IGameRoom, choice: string): Promise<DraftChoice> {
	if (choice === "network") return applyNetworkChoice(interaction, room);
	const visibility: RoomVisibility = choice === "public" ? "public" : "invite";
	if (!isWithinReach(await readChallengeReach(room.guildId), visibility)) return { ok: false, refusal: hostWords.reach.publicRefused };
	// Leaving the network is new with Edit settings: the old card had no way back from it.
	const patch: Partial<IGameRoom> = room.network ? { visibility, network: false } : { visibility };
	return { ok: true, room: (await gameRoomStore.update(room.guildId, room.roomId, patch)) ?? room };
}

export async function chooseVisibility(interaction: ButtonInteraction, room: IGameRoom, choice: string): Promise<void> {
	const chosen = await applyVisibilityChoice(interaction, room, choice);
	if (!chosen.ok) {
		// A host who never accepted the network notice is shown it, then presses the choice again.
		if (chosen.needsConsent) await answerInChannel(interaction, "here", consentPrompt({ kind: "again" }));
		else await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [chosen.refusal] });
		return;
	}
	const updated = chosen.room;
	await interaction.deferUpdate();
	await refreshCard(interaction.guild!, updated, cardStateFor(updated, { visibility: updated.visibility, pool: updated.spectatorIds ?? [] }));

	// A host choosing the PRIVATE form sees the ceiling before the refusal ever
	// could: "Your server has 6/10 private rooms open on the Starter plan." Null
	// (and therefore silent) while the tier surface is not enforcing, which is
	// production today. Fire and forget after the card edit; a failed post must
	// not undo a visibility choice that already landed. It posts where it was pressed
	// (2026-10 item 257 Phase 5), the card's own update having acknowledged the press.
	if (updated.visibility === "invite") {
		readPrivateQuotaStatus(room.guildId, interaction.user.id)
			.then((status) =>
				status ? answerInChannel(interaction, "here", { content: `Invite only. ${status}` }) : undefined
			)
			.catch((error) => console.warn("[game-rooms] private quota status failed", error));
	}
}

const isNetworkGame = (game: GameSlug): boolean => (BOT_CONSTANTS.NETWORK_GAMES as readonly string[]).includes(game);

// ── the network choice (2026-10 item 244 Phase 5b) ────────────────────
// Open to all, plus players from other network servers once the table opens: the row
// becomes a public room with network set, which the provisioner adopts like any draft,
// and the network board lists the table once it is playing and taking players.
//
// ⚠️ THE HOST THEMSELVES, AND ONLY WITH THEIR CONSENT. The board names the host in other
// servers, and consent is personal, so the router's admin override (an admin pressing a
// host's button) cannot open somebody else's table to the network; and a host who has
// not accepted the network notice is refused with needsConsent, which the caller answers
// with the notice.
async function applyNetworkChoice(interaction: HostPress, room: IGameRoom): Promise<DraftChoice> {
	const refusal = interaction.user.id === room.hostId ? await networkChoiceRefusal(interaction.client, room) : networkWords.hostRefusals.notHost;
	if (refusal) return { ok: false, refusal };
	if (!(await hasNetworkConsent(room.hostId))) return { ok: false, refusal: gameRoomsCopy.creation.networkConsent, needsConsent: true };

	// A spectator choice is dropped: a network table offers no spectator choice (its watchers in
	// other servers are its satellites' business), so it keeps the default a network table has
	// always opened with.
	return { ok: true, room: (await gameRoomStore.update(room.guildId, room.roomId, { visibility: "public", network: true, spectatorMode: null })) ?? room };
}

// Why this table cannot be opened to the network, or null: a game no satellite mirrors, a
// server that is not on the network, or a host or server the owner banned from it.
async function networkChoiceRefusal(client: Client, room: IGameRoom): Promise<string | null> {
	if (!isNetworkGame(room.game)) return networkWords.hostRefusals.notNetworkGame(gameRoomsCopy.gameLabel(room.game));
	if (!(await readNetworkGuild(client, room.guildId)).onNetwork) return networkWords.hostRefusals.notOnNetwork;
	const bans = await networkBanStore.findAgainst({ userIds: [room.hostId], guildIds: [room.guildId] });
	if (isUserBanned(bans, room.hostId)) return networkWords.hostRefusals.banned;
	if (isGuildBanned(bans, room.guildId)) return networkWords.hostRefusals.serverBanned;
	return null;
}

// ── the invite picker (F9's structural half) ──────────────────────────
// ⚠️ A StringSelect THE BOT POPULATES, so a bot cannot appear no matter what the
// client sends back; the option list and the server side re-filter both live in
// invitePicker.ts, shared with Dero's hold em rules card.
export async function openInvitePicker(interaction: ButtonInteraction, room: IGameRoom): Promise<void> {
	const guild = interaction.guild!;
	// A member the host removed is never offered again (2026-10 item 244 Phase 4).
	const options = await buildInviteOptions(guild, room.hostId, room.kickedIds ?? []);

	if (options.length === 0) {
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [gameRoomsCopy.board.pickerEmpty] });
		return;
	}

	const select = new StringSelectMenuBuilder()
		.setCustomId(`${GAME_ROOM_SELECT_PREFIX}:invite:${room.roomId}`)
		.setPlaceholder(gameRoomsCopy.board.pickerPlaceholder)
		.setMinValues(1)
		.setMaxValues(options.length)
		.addOptions(options);

	// A pick of several members is no single choice a modal holds, so it posts
	// where it was pressed (2026-10 item 257 Phase 5); handleInviteSelect refuses anyone but the host.
	await answerInChannel(interaction, "here", {
		content: gameRoomsCopy.board.pickerPrompt,
		components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select)],
	});
}

// The picker's submission. Registered separately because the registry keys select
// menus in their own map.
export async function handleInviteSelect(interaction: StringSelectMenuInteraction): Promise<void> {
	const [prefix, action, roomId] = interaction.customId.split(":");
	if (prefix !== GAME_ROOM_SELECT_PREFIX || action !== "invite" || !roomId) return;

	const guildId = interaction.guildId;
	if (!guildId || !interaction.guild) return;

	const room = await gameRoomStore.findByRoomId(guildId, roomId);
	if (!room) {
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [gameRoomsCopy.board.draftGone] });
		return;
	}
	if (room.hostId !== interaction.user.id) {
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [gameRoomsCopy.board.notYourChallenge] });
		return;
	}

	// ⚠️ RE-FILTER SERVER SIDE. The values arrive from the client, and a customId plus
	// its payload are user input however the menu was built, so the structural
	// guarantee above holds even against a hand-crafted interaction. Members the host
	// removed are filtered out here too, from the row read just above, so a picker
	// opened before a removal cannot invite them back.
	const picked = await refilterInvitees(interaction.guild, interaction.values, room.hostId, room.kickedIds ?? []);

	const saved = (await gameRoomStore.update(guildId, roomId, { spectatorIds: picked })) ?? room;
	// A new pick replaces the pool, so a member who accepted and paid (2026-10 item 263 R3-27) and
	// is not picked again is out of the draft and gets the buy in back, claimed once as ever.
	const dropped = (room.buyInPaidBy ?? []).filter((userId) => !picked.includes(userId));
	if (dropped.length > 0) await refundJoiners(room, dropped);
	// Each person the host invites onto a Casual draft takes a Dero bot's seat (Arcade 6).
	const updated = await yieldBotSeatsTo(interaction.client, room, saved);
	// Who was invited is an answer, not a state (owner rule 1, 2026-10 item 263 R3-11), and it
	// belongs to the picker the host pressed, so the picker becomes it and
	// loses its select. No ping: the host is answering their own prompt where they pressed it.
	await interaction.update({ content: gameRoomsCopy.board.pickerSaved(picked.length), components: [], allowedMentions: { parse: [] } });
	await refreshCard(interaction.guild, updated, cardStateFor(updated, { visibility: "invite", pool: picked }));
}

// ── open to all: the Join button ──────────────────────────────────────
// ⚠️ BOT FREE BY CONSTRUCTION. Bots cannot click buttons, so this path cannot admit
// one; there is nothing to filter. That is the other half of F9, and it is why the
// two visibilities need no shared "is this a bot" check.
export async function joinChallenge(interaction: ButtonInteraction, room: IGameRoom): Promise<void> {
	const actorId = interaction.user.id;

	if (actorId === room.hostId) {
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [gameRoomsCopy.board.hostCannotJoin] });
		return;
	}
	if ((room.spectatorIds ?? []).includes(actorId)) {
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [gameRoomsCopy.board.alreadyJoined] });
		return;
	}
	if ((room.pendingJoinIds ?? []).includes(actorId)) {
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [hostWords.approval.alreadyAsked] });
		return;
	}
	if ((room.spectatorIds ?? []).length >= BOT_CONSTANTS.GAME_ROOM_MAX_SPECTATORS) {
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [gameRoomsCopy.board.poolFull(BOT_CONSTANTS.GAME_ROOM_MAX_SPECTATORS)] });
		return;
	}

	// The host's say (2026-10 item 244 Phase 4): a removed member is refused, a rating
	// outside the band is refused, and a host who approves each joiner gets a request.
	const verdict = await judgeJoin(room, actorId, { alreadyApproved: false });
	if (verdict.kind === "refuse") {
		// The age gate (2026-11 item 302) is global and ahead of the network notice; the
		// member sees the yes/no prompt, or the permanent block if they already declined.
		if (verdict.reason === "noAgeConfirmation") {
			await replyWithAgeGate(interaction);
			return;
		}
		// A network table needs the network notice first (2026-10 item 244 Phase 5b); the
		// member presses Join again once they accept it.
		if (verdict.reason === "noConsent") {
			await answerInChannel(interaction, "here", consentPrompt({ kind: "again" }));
			return;
		}
		const refusal = verdict.reason === "kicked" ? hostWords.kick.refusedRejoin : hostWords.band.refused(gameRoomsCopy.gameLabel(room.game));
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [refusal] });
		return;
	}
	// A chip match is paid for on the card (2026-10 item 257 Phase 4a, item 267, and ranked Monopoly
	// and Battleship since item 276): the stake leaves the wallet now, whether the joiner goes
	// straight in or waits for the host, and goes back if they are declined, removed, or the
	// challenge is cancelled.
	if (isBuyInGame(room.game)) {
		const unpaid = await chargeJoiner(room, actorId);
		if (unpaid) {
			await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [unpaid] });
			return;
		}
	}
	if (verdict.kind === "ask") {
		await askHostToJoin(interaction, room);
		return;
	}

	// $addToSet, so two members clicking in the same tick both land and a double click
	// is a no-op rather than a duplicate entry. Null means the host removed this member
	// in the moment since the read above (the store's kickedIds filter).
	const added = await gameRoomStore.addPoolMember(room.guildId, room.roomId, actorId);
	if (!added && isKicked((await gameRoomStore.findByRoomId(room.guildId, room.roomId)) ?? room, actorId)) {
		await refundJoiners(room, [actorId]);
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [hostWords.kick.refusedRejoin] });
		return;
	}
	// On a Casual draft the joiner takes a Dero bot's seat (2026-10 item 254, Arcade 6).
	const updated = added ? await yieldBotSeatsTo(interaction.client, room, added) : room;

	await interaction.deferUpdate();
	await refreshCard(
		interaction.guild!,
		updated,
		cardStateFor(updated, { visibility: updated.visibility, pool: updated.spectatorIds ?? [] })
	);
}

// ── Accept and buy in: an invited member's Join (2026-10 item 263 R3-27) ──
// An Invite only host puts members in the pool through the picker, so they never press Join
// and never pay on the card; this is where they do, on the card's gather row. The same charge
// and ledger as Join (chargeJoiner), so a removal or a cancelled draft refunds it through
// refundJoiners, claiming the entry first, and a double press is charged once (risk R7).
// Only a member in the pool may press it: a hidden button is not a gate, and the card is public.
export async function acceptBuyIn(interaction: ButtonInteraction, room: IGameRoom): Promise<void> {
	const actorId = interaction.user.id;
	const notice = (text: string) => showNotice(interaction, { title: gameRoomsCopy.notices.holdem, sections: [text] });
	const invited = isBuyInGame(room.game) && room.visibility === "invite" && actorId !== room.hostId && (room.spectatorIds ?? []).includes(actorId) && !isKicked(room, actorId);
	if (!invited) return notice(gameRoomsCopy.holdem.acceptOnlyInvited);
	if ((room.buyInPaidBy ?? []).includes(actorId)) return notice(gameRoomsCopy.holdem.buyInAlreadyPaid);
	// A table that plays free seats every pool member at Start, so the invited member is in already.
	if (!(await isChipDraft(room))) return notice(gameRoomsCopy.holdem.acceptFreeTable);
	// Checked before the charge, so a member who must answer first is never charged for a seat.
	if (!(await hasConfirmedAge(actorId))) return replyWithAgeGate(interaction);

	const unpaid = await chargeJoiner(room, actorId);
	if (unpaid) return notice(unpaid);
	// The host may have removed this member, or the draft closed, while the charge ran. A removal
	// that already refunded claimed the entry, so this refund pays nothing twice.
	const fresh = await gameRoomStore.findByRoomId(room.guildId, room.roomId);
	if (!fresh || fresh.status !== "draft" || !(fresh.spectatorIds ?? []).includes(actorId)) {
		await refundJoiners(room, [actorId]);
		return notice(fresh && fresh.status === "draft" ? gameRoomsCopy.holdem.acceptOnlyInvited : gameRoomsCopy.board.draftGone);
	}
	await interaction.deferUpdate();
	// An invited member who buys in is a challenger arriving (2026-10 item 267, decision 14). Their
	// pool place came from the host's picker, so this is the one arrival yieldBotSeatsTo never sees.
	announceChallengers(interaction.client, fresh, false);
	await refreshDraftCard(interaction.guild!, fresh);
}

// The host approves each joiner (2026-10 item 244 Phase 4): the member goes on the
// waiting list instead of the pool, answered from the host's Requests panel, and the
// card's waiting count moves. A null from the store means the write did not apply:
// the host removed this member, or the draft ended, a moment after the read.
async function askHostToJoin(interaction: ButtonInteraction, room: IGameRoom): Promise<void> {
	const updated = await gameRoomStore.addPendingJoin(room.guildId, room.roomId, interaction.user.id);
	if (!updated) {
		await refundJoiners(room, [interaction.user.id]);
		const fresh = (await gameRoomStore.findByRoomId(room.guildId, room.roomId)) ?? room;
		const refusal = isKicked(fresh, interaction.user.id) ? hostWords.kick.refusedRejoin : gameRoomsCopy.board.draftGone;
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [refusal] });
		return;
	}
	// A request filed is work done, so it is an answer (owner rule 1, R3-11): it posts
	// where it was pressed and pings the member who asked.
	await answerInChannel(interaction, "here", { content: hostWords.approval.asked });
	// Dero tells the card's call, and the host to check Requests (2026-10 item 267, decision 14).
	announceChallengers(interaction.client, updated, true);
	await refreshDraftCard(interaction.guild!, updated);
}

// ── start the match ───────────────────────────────────────────────────
// Start match asks first (2026-10 item 257, owner item 12): the confirm's Submit
// (confirmStartMatch), or the opponent picker's Submit when the host has a choice to make,
// since choosing who plays is itself the yes, begins the start countdown (2026-10 item 267,
// decision 13), and the room channel is made only when the count ends on a draft still open.
export async function startMatch(interaction: ButtonInteraction, room: IGameRoom): Promise<void> {
	const refusal = startRefusal(room) ?? (await startSeatRefusal(room));
	if (refusal) {
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [refusal] });
		return;
	}
	if (isCountingDown(room)) {
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [gameRoomsCopy.board.countdownRunning] });
		return;
	}
	if (needsOpponentPick(room)) {
		await openOpponentPicker(interaction, room);
		return;
	}
	await showConfirm(interaction, { title: gameRoomsCopy.notices.challenge, sections: [gameRoomsCopy.confirms.start], confirmId: confirmCustomId("startok", room.roomId) });
}

/**
 * Start match's confirm: every refusal checked again on the row gatePress read again,
 * since the pool may have moved while the confirm stood open, then the room is provisioned.
 */
export async function confirmStartMatch(interaction: ConfirmInteraction, room: IGameRoom): Promise<void> {
	const refusal = startRefusal(room) ?? (await startSeatRefusal(room));
	if (refusal) {
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [refusal] });
		return;
	}
	// A picker cannot open from a modal Submit, so a pool that grew past one sends the host
	// back to the button, which opens it.
	if (needsOpponentPick(room)) {
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [gameRoomsCopy.confirms.startPickNeeded] });
		return;
	}
	if (isCountingDown(room)) {
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [gameRoomsCopy.board.countdownRunning] });
		return;
	}
	// A battleship match against a Dero bot and a cooperative game single nobody out; a
	// head to head start with one candidate seats that one (none for a bots or network start).
	const singlesOut = !isCooperativeGame(room.game) && !(room.game === "battleship" && (room.botSeats ?? 0) > 0);
	await countInThenOpen(interaction, room, singlesOut ? ((room.spectatorIds ?? [])[0] ?? null) : null);
}

// ── the start countdown (2026-10 item 267, owner decision 13) ─────────
/**
 * Count the match in, then open it. The countdown is begun before this awaits anything, so a
 * caller that checked isCountingDown just before cannot begin two; the start's slow answer is
 * begun beside it and waits for the end of the count, which reads the draft again.
 */
async function countInThenOpen(interaction: ConfirmInteraction | StringSelectMenuInteraction, room: IGameRoom, opponentId: string | null): Promise<void> {
	const answer = beginChannelAnswer(interaction, "here");
	beginStartCountdown({
		client: interaction.client,
		room,
		open: async (draft) => openAfterCountdown(interaction, await answer, draft, opponentId),
		// The draft closed during the count. Only the private fallback has a defer waiting for words;
		// a start answered where it was pressed posts nothing, since the card already says it was called off.
		calledOff: async () => {
			const pending = await answer;
			if (pending.channelId === null) await pending.send({ content: gameRoomsCopy.board.draftGone });
		},
	});
	await answer;
	await refreshDraftCard(interaction.guild!, room);
}

// The end of the count. The pool may have moved for ten seconds, so every refusal is checked
// again on the draft as it stands, and a chosen opponent who left the pool opens nothing. A start
// that opened nothing redraws the card, which no longer counts.
async function openAfterCountdown(interaction: ConfirmInteraction | StringSelectMenuInteraction, answer: PendingChannelAnswer, draft: IGameRoom, opponentId: string | null): Promise<void> {
	const guild = interaction.guild!;
	const opponentLeft = opponentId !== null && !(draft.spectatorIds ?? []).includes(opponentId);
	const refusal = startRefusal(draft) ?? (await startSeatRefusal(draft)) ?? (opponentLeft ? gameRoomsCopy.board.poolEmpty : null);
	if (refusal) {
		await showPendingNotice(interaction, answer, { title: gameRoomsCopy.notices.challenge, sections: [refusal] });
		await refreshDraftCard(guild, draft);
		return;
	}
	await provisionFromDraft(interaction, answer, draft, opponentId);
	const after = await gameRoomStore.findByRoomId(draft.guildId, draft.roomId);
	if (after?.status === "draft") await refreshDraftCard(guild, after);
}

// Every reason Start match is refused before any channel exists, the same on the press and
// on its confirm. Null when the match may start.
function startRefusal(room: IGameRoom): string | null {
	const pool = room.spectatorIds ?? [];
	// A network table may open with nobody else in the pool (2026-10 item 244 Phase 5b):
	// its players come from the network board and the room's own Buy in once it opens,
	// and a Hold'em table is built to open with no seat taken.
	// Dero bots fill seats too (2026-10 item 250 Phase 5), so a host may start against
	// bots alone.
	const bots = room.botSeats ?? 0;
	if (pool.length === 0 && !room.network && bots === 0) return gameRoomsCopy.board.poolEmpty;

	// Monopoly seats the host plus the whole pool, and its board has six seats while
	// the pool can grow to GAME_ROOM_MAX_SPECTATORS. Refused HERE, before any channel
	// exists, because the engine throws on a seventh seat and the provisioner only
	// builds the match after the channel is already up, which would strand a room
	// with no board in it.
	if (room.game === "monopoly" && pool.length + 1 + bots > MONOPOLY_MAX_SEATS) {
		return bots > 0
			? gameRoomsCopy.monopoly.tooManyWithBots(MONOPOLY_MAX_SEATS, pool.length, bots)
			: gameRoomsCopy.monopoly.tooManyPlayers(MONOPOLY_MAX_SEATS, pool.length);
	}

	// A Blackjack table has five seats (2026-10 item 254, Arcade 1), the host's among them,
	// refused here for the same reason as Monopoly's six: before any channel exists.
	if (room.game === "blackjack" && pool.length + 1 > BLACKJACK_MAX_SEATS) {
		return gameRoomsCopy.board.blackjackTooManyPlayers(BLACKJACK_MAX_SEATS, pool.length);
	}
	return null;
}

// A Hold'em table a card opens is dealt at once (2026-10 item 263 R3-27), so its Start is refused
// at the press, before any channel exists, unless the seats it would open with can deal a hand
// (HOLDEM_MIN_SEATS, Dero bots counting, owner decision 4) and fit the table. Async apart from
// startRefusal because which pool members sit depends on whether chips are on (seatsAtStart).
// A network table may open shorter, as before: its players come from the network board, which
// lists a table while it gathers, so only the seat cap is checked there. A ranked Monopoly match
// seats only its payers (2026-10 item 276, D4), so it is refused the same way when too few paid.
async function startSeatRefusal(room: IGameRoom): Promise<string | null> {
	return (await ageSeatRefusal(room)) ?? (await gameSeatRefusal(room));
}

// ⚠️ THE ONE AGE CHECK AN INVITED MEMBER MEETS (2026-11 item 302). The host's picker puts a member
// in the pool with no press of their own, and a free table seats the whole pool, so without this
// Start would walk past the gate and past a decline. The same words serve both, so the host never
// learns a member declined. Every Start path reads this, its confirm and the end of the count too.
async function ageSeatRefusal(room: IGameRoom): Promise<string | null> {
	const pool = room.spectatorIds ?? [];
	const confirmed = await Promise.all(pool.map((userId) => hasConfirmedAge(userId)));
	const waiting = pool.filter((_, index) => !confirmed[index]);
	return waiting.length > 0 ? gameRoomsCopy.board.startNeedsAge(waiting) : null;
}

async function gameSeatRefusal(room: IGameRoom): Promise<string | null> {
	if (room.game === "monopoly") return monopolyPaidSeatRefusal(room);
	if (room.game === "blackjack") return blackjackRankedSeatRefusal(room);
	if (room.game !== "holdem") return null;
	const seats = await seatsAtStart(room, room.spectatorIds ?? []);
	if (seats > BOT_CONSTANTS.HOLDEM_MAX_SEATS) return gameRoomsCopy.holdem.startTooManySeats(BOT_CONSTANTS.HOLDEM_MAX_SEATS, seats);
	if (!room.network && seats < BOT_CONSTANTS.HOLDEM_MIN_SEATS) return gameRoomsCopy.holdem.startTooFewSeats(BOT_CONSTANTS.HOLDEM_MIN_SEATS, seats);
	return null;
}

// A ranked Monopoly match's Start with fewer payers than the game's fewest seats, or null.
async function monopolyPaidSeatRefusal(room: IGameRoom): Promise<string | null> {
	if (!(await isChipDraft(room))) return null;
	const seats = await seatsAtStart(room, room.spectatorIds ?? []);
	const fewest = seatRangeOf("monopoly").min;
	return seats < fewest ? gameRoomsCopy.monopoly.tooFewPaid(fewest, seats) : null;
}

// A ranked Blackjack table is shared, never solo (2026-10 item 276, owner decision D13): its Start
// needs BLACKJACK_RANKED_MIN_SEATS human seats, counted the way the table seats them (seatsAtStart:
// the host and the payers on a chip table, the host and the pool on a free one). A casual table
// starts with anyone, and a table against Dero alone is the 🕹️games intro's free solo table.
async function blackjackRankedSeatRefusal(room: IGameRoom): Promise<string | null> {
	if (!isSharedBlackjackTable(room)) return null;
	const seats = await seatsAtStart(room, room.spectatorIds ?? []);
	const fewest = BOT_CONSTANTS.BLACKJACK_RANKED_MIN_SEATS;
	return seats < fewest ? gameRoomsCopy.board.blackjackRankedTooFew(fewest, seats) : null;
}

// Whether the host must choose who plays: more than one candidate in a head to head game.
// A battleship challenge with a Dero bot plays the bot, nobody in the pool singled out
// (2026-10 item 250 Phase 5), and ⚠️ A COOPERATIVE GAME NEVER ASKS WHO PLAYS: in hangman
// the whole pool guesses together against the host's word, so picking one of them would
// turn a party game into a duel. Everyone else stays in spectatorIds, already in the
// right field.
function needsOpponentPick(room: IGameRoom): boolean {
	if (room.game === "battleship" && (room.botSeats ?? 0) > 0) return false;
	if (isCooperativeGame(room.game)) return false;
	return (room.spectatorIds ?? []).length > 1;
}

// The host chooses who plays from the pool: a modal whose Submit (handleOpponentSelect)
// starts the match, or the select message Discord falls back to.
async function openOpponentPicker(interaction: ButtonInteraction, room: IGameRoom): Promise<void> {
	const pool = room.spectatorIds ?? [];
	const options = [];
	for (const id of pool.slice(0, BOT_CONSTANTS.GAME_ROOM_MAX_SPECTATORS)) {
		const member = interaction.guild!.members.cache.get(id) ?? (await interaction.guild!.members.fetch(id).catch(() => null));
		options.push({
			label: (member?.displayName || member?.user.username || id).slice(0, 100),
			value: id,
		});
	}
	const select = new StringSelectMenuBuilder()
		.setCustomId(`${GAME_ROOM_SELECT_PREFIX}:opponent:${room.roomId}`)
		.setPlaceholder(gameRoomsCopy.board.chooseOpponentPlaceholder)
		.setMinValues(1)
		.setMaxValues(1)
		.addOptions(options);

	await showPicker(interaction, {
		action: "opponent",
		roomId: room.roomId,
		title: gameRoomsCopy.notices.challenge,
		prompt: gameRoomsCopy.board.chooseOpponentPrompt,
		label: gameRoomsCopy.board.chooseOpponentPlaceholder,
		select,
	});
}

// The opponent picker's submission, for the multi-joiner case: from its modal, or from
// the select message Discord falls back to when it refuses the modal.
export async function handleOpponentSelect(interaction: StringSelectMenuInteraction | ModalSubmitInteraction): Promise<void> {
	const [prefix, action, roomId] = interaction.customId.split(":");
	if (!isPickerPrefix(prefix) || action !== "opponent" || !roomId) return;

	const guildId = interaction.guildId;
	if (!guildId || !interaction.guild) return;

	const room = await gameRoomStore.findByRoomId(guildId, roomId);
	if (!room) {
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [gameRoomsCopy.board.draftGone] });
		return;
	}
	if (room.hostId !== interaction.user.id) {
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [gameRoomsCopy.board.notYourChallenge] });
		return;
	}
	// A picker outlives its card (2026-10 item 276, audit P3): a second picker submitted after the
	// first started the match would otherwise redraw the live match's card as a draft and count in
	// a start that can only fail, so a card no longer a draft is gone as far as this Submit goes.
	if (room.status !== "draft") {
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [gameRoomsCopy.board.draftGone] });
		return;
	}

	// A member the host removed after this picker opened is out of the pool by now, so
	// the pool check refuses them; isKicked says so outright rather than leaning on it.
	const chosen = pickedValues(interaction)[0];
	if (!chosen || !(room.spectatorIds ?? []).includes(chosen) || isKicked(room, chosen)) {
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [gameRoomsCopy.board.poolEmpty] });
		return;
	}
	if (isCountingDown(room)) {
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [gameRoomsCopy.board.countdownRunning] });
		return;
	}
	await countInThenOpen(interaction, room, chosen);
}

// Shared tail of both start paths: promote the chosen member, provision, and close
// out the card. One function so the two entry points cannot diverge about who ends up
// a player and who ends up a spectator.
async function provisionFromDraft(
	interaction: ConfirmInteraction | StringSelectMenuInteraction,
	// The start's slow answer, already acknowledged: it posts where it was pressed (2026-10
	// item 257 Phase 5), or privately where that channel does not exist.
	answer: PendingChannelAnswer,
	room: IGameRoom,
	// Null for a cooperative game, where the whole pool plays and there is nobody to
	// single out.
	opponentId: string | null
): Promise<void> {
	const guild = interaction.guild!;
	const stored = await guildConfigStore.findByGuildId(guild.id);
	const config = stored as unknown as { gamesCategoryId?: string | null; adminRoleId?: string | null } | null;

	const categoryId = config?.gamesCategoryId;
	const category = categoryId ? await guild.channels.fetch(categoryId).catch(() => null) : null;
	if (!category || category.type !== ChannelType.GuildCategory) {
		await answerOpenRefusal(interaction, answer, { ok: false, reason: "noArcadeCategory" });
		return;
	}

	// Head to head: the chosen opponent plays and everyone else in the pool is left over.
	// Cooperative: the WHOLE pool plays and nobody is left over.
	//
	// The leftovers watch only under the host's Invite only spectator setting (2026-10
	// item 254, Arcade 11), written as explicit spectators. Open to spectators drops them,
	// because the single @everyone entry already covers watching and per-member entries
	// would reintroduce the O(members) cost it exists to avoid; No spectators drops them
	// because nobody but the players sees the room.
	const pool = room.spectatorIds ?? [];
	const cooperative = isCooperativeGame(room.game);
	// A head to head match against a Dero bot (battleship) seats the host alone; the bot is
	// the opponent, in the match's own state, never in playerIds (botSeat.ts).
	const humanOpponents = opponentId ? [opponentId] : [];
	const playerIds = cooperative ? [room.hostId, ...pool] : [room.hostId, ...humanOpponents];
	const others = cooperative ? [] : pool.filter((id) => id !== opponentId);
	const spectatorIds = effectiveSpectatorMode(room.visibility, room.spectatorMode) === "invite" ? others : [];
	const botIds = botSeatIdsFor(room.game, playerIds.length, room.botSeats ?? 0);

	// A chip match seats everyone who paid on the card, and charges the host their own seat here
	// (item 257 Phase 4a, item 267, item 276); a short wallet stops the start before any channel
	// exists. A head to head match settles its chosen opponent alone, who must have paid, so every
	// other payer on a Battleship wager card has their wager back (D10).
	const settled = await settleDraftBuyIns(room, cooperative ? pool : humanOpponents, { everyonePays: !cooperative });
	// A short wallet is a state, so a notice titled for the room, never a ping.
	if (!settled.ok) {
		await showPendingNotice(interaction, answer, { title: gameRoomsCopy.notices.room, sections: [settled.reason] });
		return;
	}
	const paidSeats = settled.seats;
	// A ranked Monopoly match seats only those who paid its buy in (D4): an invited member who
	// never pressed Accept and buy in has no seat in a pot they paid nothing into. A table keeps
	// its whole pool on the row, since its own engine seats only the payers.
	const matchPlayerIds = paidSeats?.charged && isPotGame(room.game) ? paidSeats.userIds : playerIds;

	// Written against the pool as it is stored NOW, not as Start read it (gameRoomStore.seatDraft),
	// so a member removed or gone from the server since then is neither seated nor let in. The
	// channel's overwrites below come from what was written.
	const seated = await gameRoomStore.seatDraft(room.guildId, room.roomId, room.hostId, matchPlayerIds, spectatorIds);
	if (!seated) {
		// Call it off, the idle sweep or the leave watcher closed the draft first: give the host's
		// seat back the way a refused open does, and say the challenge is gone.
		if (paidSeats) await refundOpenedSeats(room, paidSeats);
		await answerOpenRefusal(interaction, answer, { ok: false, reason: "calledOff" });
		return;
	}

	const host = guild.members.cache.get(room.hostId) ?? (await guild.members.fetch(room.hostId).catch(() => null));
	const result = await RoomProvisioner.open({
		guild,
		category: category as CategoryChannel,
		game: room.game,
		hostId: room.hostId,
		hostDisplayName: host?.displayName ?? host?.user.username ?? "player",
		playerIds: seated.playerIds,
		spectatorIds: seated.spectatorIds,
		visibility: room.visibility,
		spectatorMode: room.spectatorMode ?? null,
		adminRoleId: config?.adminRoleId ?? null,
		// The draft row already exists, so the provisioner must adopt it rather than
		// insert a second one and collide with the unique index.
		existingRoomId: room.roomId,
		monopolyAuctions: room.monopolyAuctions ?? false,
		botIds,
		draftSeats: paidSeats ?? undefined,
	});

	if (!result.ok) {
		// The host's seat is the one Start charged outside the ledger; refundJoiners claims each
		// joiner's entry first, so a cancel that already refunded them pays nobody twice.
		if (paidSeats) await refundOpenedSeats(room, paidSeats);
		await answerOpenRefusal(interaction, answer, result);
		return;
	}
	// The start claim emptied the ledger (gameRoomStore.claimForPlay): those buy ins are stacks
	// at the table now, paid back by the table.

	// A Blackjack table opens once its room is up (2026-10 item 254, Arcade 1): on a chip table
	// every seat the card paid for and the start claim still found paid, on a free one every
	// gathered player (item 267). A table that cannot start has already closed its room and given
	// its stacks back.
	const blackjackSeats = result.seats ?? paidSeats ?? freeSeatsOf(result.room);
	if (room.game === "blackjack" && !(await startBlackjackRoomBoard(guild, result.room, result.channel, blackjackSeats))) {
		await answer.send({ embeds: [errorEmbed(gameRoomsCopy.errors.createFailed)] });
		return;
	}

	// Nothing posts in 💬dero-commands once the room is open (2026-10 item 263 R3-24): the room's
	// opener pings its players there. Only the no channel fallback still has a private defer
	// waiting, so only it names the room.
	if (answer.channelId === null) await answer.send({ content: gameRoomsCopy.board.cardStarted(result.channel.id) });
	// A network table is now playing and taking players, which is what the board lists.
	if (room.network) scheduleNetworkBoardRefresh();
	// A ranked Blackjack table keeps its card open while it deals (2026-10 item 276, D14), showing
	// its seats with Join; every other card says the match is under way and offers nothing more.
	const tableSeats = room.game === "blackjack" ? sharedTableSeatsOf(result.channel.id) : null;
	await refreshCard(
		guild,
		result.room,
		tableSeats ? tableCardState(result.room, result.channel.id, tableSeats) : cardStateFor(result.room, { visibility: room.visibility, pool: [], startedChannelId: result.channel.id })
	);
}

// ── rematch: the next match in the same channel ──────────────────────
// What:  pressed on a FINISHED room's result card, it starts the next match of the same
//        game IN THE SAME CHANNEL. A new GameRoom row takes the channel over; the
//        finished row keeps its transcript and lets the channel go.
// Who:   any player of the finished room (GAME_ROOM_ACTIONS.rematch is playersOnly). The
//        presser hosts the rematch, and every player of the finished match is seated
//        again with the same visibility and spectators. Solo rooms included.
// When:  at most once per finished room. findByRematchedFrom answers a scrolled back
//        press; the release in takeOverChannel is the atomic claim when two players
//        press in the same moment.
// Where: ⚠️ THE ORDER OF THE TWO ROW WRITES IS THE SAFETY PROPERTY. The new row is
//        created ALREADY POINTING AT THE CHANNEL, and only then does the finished row let
//        it go. A crash between the two leaves two rows on one channel, which the
//        finished row's archive clock and the idle sweep both clean up. The reverse order
//        would leave a moment where NO row points at the channel, and a crash there
//        strands a locked channel nothing will ever delete.
// How:   ① refuse, writing nothing, on status, an earlier rematch, a vanished channel or
//        the presser's admission (their one room, the guild cap, the private ceiling);
//        ② take the channel over; ③ say on the result card who started it; ④ unlock the
//        channel for the new players; ⑤ seed the match through the provisioner's own
//        seeding, exactly as a first match is seeded.
export async function rematchFromRoom(interaction: ButtonInteraction, room: IGameRoom): Promise<void> {
	const check = await checkRematch(interaction, room);
	if (!check.ok) {
		await showRefusalNotice(interaction, check.reply);
		return;
	}

	// A rematch's stakes (2026-10 items 267 and 276), every one taken in checkRematch. Until the
	// rematch row is born holding them on its draft ledger, a failure gives them back from here;
	// from then on the row's own refunds and its start claim carry them.
	const charge: RematchCharge = { seats: check.hostSeats, ledgered: false };
	try {
		// Everything below writes rows and talks to Discord several times over, which can
		// run past the three second interaction window. Deferring the UPDATE (rather than a
		// reply) is what lets ③ edit the result card the button lives on.
		//
		// ⚠️ INSIDE THE TRY, because checkRematch has already taken the stakes. A press whose
		// checks ran past Discord's window fails this defer (10062), and outside the try that
		// lost every stake with nothing ever giving it back (bot audit 2026-10-30).
		await interaction.deferUpdate();
		const failure = await playRematchInPlace(interaction, room, check, charge);
		if (failure) {
			if (!charge.ledgered && charge.seats) await refundSeatsDirectly(charge.seats);
			await answerInChannel(interaction, "here", { content: failure });
		}
	} catch (error) {
		// A Mongo or Discord failure mid way. Whatever was written is safe to leave (see
		// Where above): a new row that never reached "playing" is a draft the idle sweep
		// closes, and its channel is archived through it.
		console.error("[game-rooms] rematch failed", { guildId: room.guildId, roomId: room.roomId, error });
		if (!charge.ledgered && charge.seats) await refundSeatsDirectly(charge.seats);
		await answerInChannel(interaction, "here", { content: gameRoomsCopy.errors.createFailed });
	}
}

// The stakes a rematch has taken, and whether the rematch row's draft ledger holds them yet.
interface RematchCharge {
	seats: PaidSeats | null;
	ledgered: boolean;
}

// What a rematch that may start carries on: the channel it plays in, the host's buy in, and the
// players it seats (the finished match's, minus anyone who left the server, the presser hosting).
interface RematchReady {
	ok: true;
	channel: TextChannel;
	hostSeats: PaidSeats | null;
	playerIds: string[];
}

type RematchCheck = RematchReady | { ok: false; reply: { content: string } | { embeds: EmbedBuilder[] } };

// ① Every reason to refuse a rematch, checked before anything is written. On success it
// hands back the channel the rematch will play in.
async function checkRematch(interaction: ButtonInteraction, room: IGameRoom): Promise<RematchCheck> {
	// The result card only exists on a finished room, but its buttons live as long as
	// the message: refuse by STATUS, exactly like the board controls.
	if (room.status !== "finished") return { ok: false, reply: { content: gameRoomsCopy.errors.notFound } };

	// Solo visibility rematches only for the solo games whose result card offers it
	// (roomTypes.SOLO_REMATCH_GAMES, every solo game since 2026-10 item 267 decision 8):
	// solo-rps asks its throw in the room, and a coin flip or a dice roll plays its round as
	// the rematch seeds (playRematchInPlace). Any other game with solo visibility is a row no
	// current path writes, and seeding it would open the wrong thing.
	if (room.visibility === "solo" && !isSoloRematchGame(room.game)) {
		return { ok: false, reply: { content: gameRoomsCopy.errors.notFound } };
	}

	// ⚠️ NO REMATCH AT A TABLE THAT SEATED OTHER SERVERS (2026-10 item 244 Phase 5a). A
	// rematch plays on in the host's channel, which those players cannot see, and taking
	// the channel over clears this row's archive clock, so its satellites in other servers
	// would never be swept. Refused before anything is written; they archive with this room.
	if ((room.satellites ?? []).length > 0) {
		return { ok: false, reply: { content: rokCommanderCopy.arcadeSatellites.rematchRefused } };
	}

	if (await gameRoomStore.findByRematchedFrom(room.guildId, room.roomId)) {
		return { ok: false, reply: { content: gameRoomsCopy.errors.rematchAlreadyOffered } };
	}

	// The channel is what a rematch plays in, so a room whose channel is gone (archived,
	// or deleted by an admin a moment ago) has nothing to rematch in.
	const channel = await resolveRoomChannel(interaction.client, room.channelId);
	if (!channel) return { ok: false, reply: { content: gameRoomsCopy.errors.notFound } };

	// ⚠️ THE SEAT COUNT IS CHECKED BEFORE ANY WRITE (2026-10 item 276, audit P1-5). A player the
	// host removed is already off playerIds and one who left the server is left out here, so a
	// Monopoly match whose second player was removed would rematch with one seat; its engine then
	// threw after the row was playing, and nothing ever closed it, holding the host's slot.
	const { playerIds } = resolveRoomSeats(room.visibility, interaction.user.id, await playersStillInServer(interaction.guild!, room.playerIds));
	const seats = playerIds.length + botSeatIdsFor(room.game, playerIds.length, room.botSeats ?? 0).length;
	if (!seatsFit(room.game, seats)) {
		const range = seatRangeOf(room.game);
		return { ok: false, reply: { content: gameRoomsCopy.errors.rematchSeats(range.min, range.max, seats) } };
	}
	// A ranked Blackjack table is shared, never solo (2026-10 item 276, D13), so its rematch needs
	// as many players as its Start did.
	const fewest = BOT_CONSTANTS.BLACKJACK_RANKED_MIN_SEATS;
	if (isSharedBlackjackTable(room) && seats < fewest) return { ok: false, reply: { content: gameRoomsCopy.board.blackjackRankedTooFew(fewest, seats) } };

	const admission = await checkRoomAdmission({ guild: interaction.guild!, hostId: interaction.user.id, visibility: room.visibility });
	// Every admission refusal (one room per host, a full server, the private ceiling, the
	// reach) is a state, so it opens as a titled notice rather than an error embed (R3-12).
	if (admission) return { ok: false, reply: { content: describeRoomOpenFailure(admission) } };

	// A chip table's or a ranked pot's rematch takes a fresh stake from every returning player (2026-10
	// item 267 decision 8, item 276 for Monopoly and Battleship), LAST, so no refusal above has to
	// give it back. A short host, or too few payers for the game, is a state refused here with every
	// stake already taken given back.
	const charge = chargesRematchStake(room.game) ? await chargeRematchSeats(interaction.client, room, interaction.user.id, playerIds) : null;
	if (charge && "refusal" in charge) return { ok: false, reply: { content: charge.refusal } };
	// A ranked Monopoly match seats only those who paid its buy in (D4), the way its Start does.
	const seated = charge?.charged && isPotGame(room.game) ? charge.userIds : playerIds;

	return { ok: true, channel, hostSeats: charge, playerIds: seated };
}

// The finished match's players who are still in the server (2026-10 item 276, found in Phase 2):
// a match goes on without a member who leaves it, so they stay on its playerIds, and a rematch
// must not seat them again. Only Discord's own Unknown Member answer drops one (isGone), so a
// fetch that failed for any other reason keeps the player rather than losing them on a blip.
async function playersStillInServer(guild: Guild, playerIds: readonly string[]): Promise<string[]> {
	const present: string[] = [];
	for (const userId of playerIds) {
		const known = guild.members.cache.has(userId);
		if (known || !(await isGone(() => guild.members.fetch(userId), RESTJSONErrorCodes.UnknownMember))) present.push(userId);
	}
	return present;
}

// The games whose rematch charges its stake again: a Blackjack table (2026-10 item 267) and a
// ranked Monopoly or Battleship pot (2026-10 item 276, found in Phase 6b: they used to play free).
const chargesRematchStake = (game: GameSlug): boolean => isBlackjackRoomGame(game) || isPotGame(game);

/**
 * Every seat of a rematch that stakes chips, charged again by the one chip rule the draft reads
 * (isChipDraft: ranked, no bots, the server's chips on, and a stake set): the presser first, then
 * each returning player, one who cannot pay left out with a line in the room. A free match charges
 * nobody and still answers its seats, so the deal knows what it plays for. Refused, with every
 * stake taken given back, when the presser cannot pay or the game is left short of what its Start
 * would need: a ranked Blackjack table under two seats (D13), ranked Monopoly under its fewest
 * seats (D4), or a Battleship wager the other captain cannot cover (D10). The charges go on the
 * rematch row's draft ledger as it is created (takeOverChannel), never a second ledger.
 */
async function chargeRematchSeats(client: Client, room: IGameRoom, hostId: string, playerIds: readonly string[]): Promise<PaidSeats | { refusal: string }> {
	const buyIn = draftBuyInOf(room);
	const others = playerIds.filter((userId) => userId !== hostId);
	if (!(await isChipDraft(room))) return { buyIn, userIds: [hostId, ...others], charged: false };
	if (!(await takeChips({ userId: hostId }, buyIn))) return { refusal: gameRoomsCopy.holdem.notEnoughChips(buyIn) };

	const { paid, short } = await chargeSeats(others, buyIn);
	const seats: PaidSeats = { buyIn, userIds: [hostId, ...paid], charged: true };
	const refusal = rematchSeatRefusal(room, seats, short);
	if (refusal) {
		await refundSeatsDirectly(seats);
		return { refusal };
	}
	for (const userId of short) {
		const text = isBlackjackRoomGame(room.game) ? gameRoomsCopy.trail.blackjackRematchShort(userId, buyIn) : gameRoomsCopy.trail.rematchStakeShort(userId, buyIn);
		await roomTrail
			.postMove(client, room, { actorId: userId, kind: "system", text })
			.catch((error) => console.warn("[game-rooms] the rematch buy in line could not be posted", { roomId: room.roomId, error }));
	}
	return seats;
}

// Why a charged rematch cannot start with the seats that paid, by the rule its game's Start keeps.
function rematchSeatRefusal(room: IGameRoom, seats: PaidSeats, short: readonly string[]): string | null {
	const paidSeats = seats.userIds.length;
	if (isSharedBlackjackTable(room) && paidSeats < BOT_CONSTANTS.BLACKJACK_RANKED_MIN_SEATS) return gameRoomsCopy.board.blackjackRankedTooFew(BOT_CONSTANTS.BLACKJACK_RANKED_MIN_SEATS, paidSeats);
	if (room.game === "monopoly" && paidSeats < seatRangeOf("monopoly").min) return gameRoomsCopy.monopoly.tooFewPaid(seatRangeOf("monopoly").min, paidSeats);
	if (room.game === "battleship" && short.length > 0) return gameRoomsCopy.holdem.opponentNotPaid(short[0], seats.buyIn);
	return null;
}

// ② to ⑤. Returns the sentence to tell the presser when the rematch could not start,
// or null once the new match is playable.
async function playRematchInPlace(interaction: ButtonInteraction, finished: IGameRoom, check: RematchReady, charge: RematchCharge): Promise<string | null> {
	const { channel } = check;
	const guild = interaction.guild!;
	const hostId = interaction.user.id;

	const ledger = charge.seats?.charged ? charge.seats.userIds : [];
	// The row holds the stakes from the moment it is created: a row that never starts is a draft,
	// whose finish (the idle sweep) refunds its ledger, and its start claim carries them to the
	// table or the pot. takeOverChannel says so through onLedgered BEFORE its next write, so a
	// failure after the create can no longer refund them directly as well (bot audit 2026-10-30).
	const takeover = await takeOverChannel(finished, hostId, channel.id, check.playerIds, ledger, () => {
		charge.ledgered = true;
	});
	if (!takeover.ok) {
		return takeover.reason === "alreadyHosting" ? gameRoomsCopy.errors.alreadyHosting(null) : gameRoomsCopy.errors.rematchAlreadyOffered;
	}
	const next = takeover.room;

	// ③ The finished room's result card now says who started the rematch, in place of
	// the archive notice that is no longer true, and drops its buttons: the finished
	// row owns no channel to archive and has spent its one rematch. Cosmetic, so a
	// failed edit is logged and the rematch carries on.
	await interaction
		.editReply({ embeds: [rematchedResultEmbed(interaction.message.embeds[0] ?? roomResultEmbed(finished.winnerId), hostId)], components: [] })
		.catch((error) => console.warn("[game-rooms] failed to mark the result card rematched", { roomId: finished.roomId, error }));

	// ④ The finished room left an @everyone SendMessages deny behind; the new match gets
	// the playing matrix for its own players. The finished opener is unpinned so the
	// pinned card in the channel is always the live match's.
	await roomLifecycle.applyRoomPhase(interaction.client, channel, next, "playing");
	if (finished.openerMessageId) await channel.messages.unpin(finished.openerMessageId).catch(() => undefined);

	// ⑤ Seeded exactly as RoomProvisioner seeds a first match of this game. A rematch
	// opens a standard hold em table, the same as a board challenge does: a table's
	// custom terms come only from Dero's rules card.
	const seeded = await seedRoom({
		guild,
		channel,
		room: next,
		game: next.game,
		hostId,
		playerIds: next.playerIds,
		visibility: next.visibility,
		spectatorMode: next.spectatorMode ?? null,
		monopolyAuctions: next.monopolyAuctions,
		botIds: botSeatIdsFor(next.game, next.playerIds.length, next.botSeats ?? 0),
		// The stakes on the row's ledger, so the start claim seats exactly who paid, opens a ranked
		// pot (D4, D10) and writes a Blackjack table's stacks in the claim's own write (2026-10 item 276).
		...(charge.seats ? { draftSeats: charge.seats } : {}),
	});
	// The rematch row closed before it could start (the idle sweep or the leave watcher finished
	// it first), so it seats nothing; its finish already locked the channel and started its clock.
	if (!seeded) return gameRoomsCopy.errors.createFailed;
	const started = seeded.room;

	// A Blackjack rematch opens its table the way its first match did, every seat paid again
	// (2026-10 item 267), with the seats the start claim left; on a chip table that claim already
	// wrote the stacks ledger. A table that cannot start closes its room, and finish pays it back.
	const tableSeats = seeded.seats ?? charge.seats;
	if (next.game === "solo-blackjack" && tableSeats) {
		if (!(await startSoloBlackjackBoard(guild, started, channel, rematchHostOf(interaction), tableSeats))) {
			return gameRoomsCopy.errors.createFailed;
		}
	}
	if (next.game === "blackjack" && tableSeats) {
		if (!(await startBlackjackRoomBoard(guild, started, channel, tableSeats))) return gameRoomsCopy.errors.createFailed;
	}
	// A coin flip or dice rematch plays its round now, the way its room's open did (2026-10 item
	// 267, decision 8), and finishes the new row, whose result card offers the next Rematch. A
	// round that cannot post closes the row as abandoned inside playSoloLuckRoom, so nothing
	// is left holding the presser's one room slot.
	if (isSoloLuckGame(next.game)) await playSoloRoundAtOpen(interaction.client, next.game, started, channel, rematchHostOf(interaction));
	return null;
}

// The presser of a solo rematch as its table or round names them: their server name where the
// member is cached, else their Discord name.
function rematchHostOf(interaction: ButtonInteraction): SoloHost {
	const member = interaction.guild?.members.cache.get(interaction.user.id);
	const displayName = member?.displayName ?? interaction.user.globalName ?? interaction.user.username;
	return { userId: interaction.user.id, displayName, user: interaction.user };
}

type ChannelTakeover = { ok: true; room: IGameRoom } | { ok: false; reason: "alreadyHosting" | "rematchTaken" };

// ② The two row writes, in the order the header above explains: the new row is born on
// the channel, then the finished row releases it. The new row is a "draft" until
// seedRoom moves it to "playing", like every room before its match is seeded.
async function takeOverChannel(
	finished: IGameRoom,
	hostId: string,
	channelId: string,
	playerIds: string[],
	buyInPaidBy: readonly string[],
	onLedgered: () => void
): Promise<ChannelTakeover> {
	const { spectatorIds } = resolveRoomSeats(finished.visibility, hostId, playerIds, finished.spectatorIds);

	let next: IGameRoom;
	try {
		next = await gameRoomStore.create({
			guildId: finished.guildId,
			game: finished.game,
			hostId,
			visibility: finished.visibility,
			playerIds,
			spectatorIds,
			channelId,
			rematchedFromRoomId: finished.roomId,
			// The same match settings as the game it rematches. Nothing else carries
			// them: Dero voice in particular is read off the ROW on every Monopoly move.
			monopolyAuctions: finished.monopolyAuctions ?? false,
			deroVoice: refereeOn(finished),
			// A Turbo Hold'em table rematches at Turbo (2026-12 item 493 Phase 4).
			holdemSpeed: finished.holdemSpeed ?? null,
			// And the host controls (2026-10 item 244 Phase 4), above all who was removed:
			// the rematch plays in the SAME channel, so a member removed from it stays
			// removed, and a public Hold'em rematch's Buy in refuses them like the first.
			ratingBand: finished.ratingBand ?? "any",
			requireApproval: finished.requireApproval ?? false,
			kickedIds: finished.kickedIds ?? [],
			// The same Dero bots sit down again (2026-10 item 250 Phase 5), and a Casual match's
			// rematch stays unrated like it (2026-10 item 254, Arcade 6).
			botSeats: finished.botSeats ?? 0,
			casual: finished.casual ?? false,
			// And the same people watch (2026-10 item 254, Arcade 11): the rematch's unlock
			// and its invite follow the setting the host chose for the first match.
			spectatorMode: finished.spectatorMode ?? null,
			// A Blackjack rematch charges the same buy in again (2026-10 item 267, decision 8).
			holdemBuyIn: finished.holdemBuyIn ?? null,
			// Every stake checkRematch took, born on the row's draft ledger (2026-10 item 276), so no
			// moment after this write holds a stake that no refund reaches.
			buyInPaidBy: [...buyInPaidBy],
		});
	} catch (error) {
		// Almost certainly the partial unique index catching a room the presser opened
		// after findRematchRefusal looked. Nothing was written, so nothing to undo.
		console.error("[game-rooms] rematch row create failed", { guildId: finished.guildId, hostId, error });
		return { ok: false, reason: "alreadyHosting" };
	}
	// From here the stakes live on the new row's ledger, and only a claim on that ledger pays them.
	onLedgered();

	if (!(await roomLifecycle.releaseChannel(finished))) {
		// The claim was lost: another player's rematch took the channel first, or the
		// sweep archived the room a moment ago. This row must not stay on the channel, so
		// it is archived, which frees the presser's host slot and clears its channelId.
		// Its stakes go back FIRST and by claiming the row's own entries, so a crash or a
		// Mongo error before the archive leaves a draft the idle sweep finds already empty
		// rather than one it would refund a second time.
		await refundAllJoiners(next);
		await gameRoomStore.markArchived(next.guildId, next.roomId);
		return { ok: false, reason: "rematchTaken" };
	}
	return { ok: true, room: next };
}

// ── Play Dero instead (post-launch plan item 13) ──────────────────────
// What:  the host of a coin flip, dice roll or rps challenge plays one round against
//        Dero instead of waiting on a member. The draft closes and the round plays in a
//        solo room of the host's own (soloRooms, 2026-10 item 254, Arcade 1), so nothing
//        is played in ⚔️challenges.
// Who:   a card's `dero` button (strict host only: HOST_STRICT_ACTIONS), Edit settings'
//        Who you play: Dero, and, with no draft to close, the creation modal's Who you play:
//        Dero (playDeroRound, 2026-10 item 263 Phase 2a), which posts no card.
// Where: soloLuck is the ONE solo round, shared with /mini-game against Dero and the
//        🕹️games row, so the odds and the pay cannot drift between the three doors. An rps
//        round asks for its throw IN its room, through the turn prompt (soloLuckRoom,
//        2026-10 item 257 Phase 4b), so the press asks nothing here and a rematch can ask
//        again in the same channel.
// How:   ① refuse anything but a luck draft; ② archive the draft, which frees the
//        host's one room slot exactly like Call it off, so the solo room may take it (the
//        slot a Play Dero press could find held is this very draft, which is why it needs no
//        offer to close one); ③ open the solo room, which plays the coin or the dice at once
//        and prompts the rps throw; ④ close the card with the line that points at the room.
export async function playDero(interaction: HostPress, room: IGameRoom): Promise<void> {
	if (!isDeroPlayable(room.game)) {
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [gameRoomsCopy.errors.controlRetired] });
		return;
	}
	const guild = interaction.guild;
	if (!guild) return;
	// Acknowledged quietly first: opening a room is a channel create plus its opener, which
	// can run past Discord's three second window.
	const answer = await beginChannelAnswer(interaction, "here");
	await gameRoomStore.markArchived(room.guildId, room.roomId);
	// The card closes without its own room, so its voice request goes with it (item 267).
	void releaseCard(guild, room.roomId);

	const channel = await openDeroRoom(interaction, guild, room.game, answer);
	const resultLine = channel ? gameRoomsCopy.board.cardPlayedDero(room.hostId, channel.id) : gameRoomsCopy.board.cardDeroUnavailable(room.hostId);
	await refreshCard(guild, room, cardStateFor(room, { visibility: room.visibility, resultLine }));
}

// The creation modal's Who you play: Dero: the same round with no draft to close and no card.
async function playDeroRound(interaction: ConfirmInteraction, guild: Guild, game: SoloLuckGame): Promise<void> {
	const answer = await beginChannelAnswer(interaction, "here");
	await openDeroRoom(interaction, guild, game, answer);
}

// ③ The solo room itself, the one tail of every Play Dero door. The room's opener pings the
// member there, so nothing posts in 💬dero-commands (2026-10 item 263 R3-24); only the no
// channel fallback's private defer still waits for a word. Null when the room did not open.
async function openDeroRoom(interaction: HostPress, guild: Guild, game: SoloLuckGame, answer: PendingChannelAnswer): Promise<TextChannel | null> {
	const member = guild.members.cache.get(interaction.user.id);
	const opened = await openSoloRoom(guild, soloLuckSlugFor(game), {
		userId: interaction.user.id,
		displayName: member?.displayName ?? interaction.user.globalName ?? interaction.user.username,
		user: interaction.user,
	});
	if (!opened.ok) {
		await answerSoloRefusal(interaction, answer, opened);
		return null;
	}
	if (answer.channelId === null) await answer.send({ content: gameRoomsCopy.board.cardStarted(opened.channel.id) });
	return opened.channel;
}

/**
 * A solo room that would not open, answered after its press was acknowledged. A held slot is
 * only a race by now, since every solo start refuses it at the press (2026-10 item 263 R3-9),
 * so it is a notice linking the card or the room that holds it, never an error embed pinging
 * where it was pressed; every other refusal is answered by answerOpenRefusal. Shared with arcadeHost.
 */
export async function answerSoloRefusal(interaction: RepliableInteraction, answer: PendingChannelAnswer, failure: Exclude<SoloOpenResult, { ok: true }>): Promise<void> {
	if (failure.reason !== "alreadyHosting") {
		await answerOpenRefusal(interaction, answer, failure);
		return;
	}
	const line = await heldSlotLine(interaction.guildId ?? "", interaction.user.id);
	await showPendingNotice(interaction, answer, { title: gameRoomsCopy.notices.room, sections: [line] });
}

// The open refusals that are Dero failing (a permission it lacks, a create Discord refused):
// the only ones that keep the error embed. Every other reason (a full server, the private
// ceiling, the reach, no arcade, a held slot) is a state the member can act on.
const ROOM_OPEN_FAILURES: ReadonlySet<string> = new Set(["missingPermissions", "createFailed"]);

/**
 * A room that would not open, answered after its press was acknowledged: a state as a private
 * notice titled for the room (owner rule 1 of the Round 3 list, 2026-10 item 263), a real
 * failure as the error embed in the answer channel. Shared by the solo starts and a draft start.
 */
async function answerOpenRefusal(interaction: RepliableInteraction, answer: PendingChannelAnswer, failure: Exclude<SoloOpenResult, { ok: true }>): Promise<void> {
	const line = describeSoloOpenFailure(failure);
	if (ROOM_OPEN_FAILURES.has(failure.reason)) {
		await answer.send({ embeds: [errorEmbed(line)] });
		return;
	}
	await showPendingNotice(interaction, answer, { title: gameRoomsCopy.notices.room, sections: [line] });
}

// Where the host's one slot is held: the card of a draft, linked, or the channel of a match.
async function heldSlotLine(guildId: string, hostId: string): Promise<string> {
	const [existing, ids] = await Promise.all([gameRoomStore.findOpenByHost(guildId, hostId), readChallengeChannelIds(guildId)]);
	if (existing?.status === "draft") return gameRoomsCopy.errors.alreadyHostingCard(challengeCardLink(ids, existing));
	return gameRoomsCopy.errors.alreadyHosting(existing?.channelId ?? null);
}

// ── Play vs bots (2026-10 item 250 Phase 5) ───────────────────────────
// What:  the host chooses how many Dero bots sit down when the match starts: a private
//        select of 0 to the game's most (botSeat.maxBotSeats), answered on the draft row.
// Who:   the host alone (HOST_STRICT_ACTIONS), on the button and again on the select,
//        since a select's customId is reachable without the button.
// Where: ⚠️ THE ONLY DOOR A BOT COMES THROUGH. The invite picker and the Join button stay
//        closed to bots, structurally, so a bot never sits down unless a member chose it.
//        Every change is one bot.slot line in 🗒️admin-log.
const BOT_COUNT_FIELD = "bots";

// Why bots cannot join this draft, or null when they can: a game no bot plays, a network
// table, or a server whose admin switched bots off since the card opened.
async function botRefusal(room: IGameRoom): Promise<string | null> {
	if (!takesBots(room.game) || room.network) return gameRoomsCopy.board.botsNotHere;
	const config = await guildConfigStore.findByGuildId(room.guildId);
	return botsAllowedIn(config) ? null : gameRoomsCopy.board.botsOff;
}

// ⚠️ A RATED CARD TAKES NO BOT THROUGH THE ADD BOTS BUTTON. A rated card lives in 🏆rated-challenges,
// its match is fixed at creation, and a match with a bot is never rated, so the picker refuses it
// (the card does not even show the button). The creation modal's Casual with bots choice never
// comes through here: it decides the match BEFORE the card posts, so that card is not rated.
async function pickerRefusal(room: IGameRoom): Promise<string | null> {
	if (challengeBadge(room.game, room.botSeats ?? 0, room.casual ?? false) === "rated") return gameRoomsCopy.board.botsNotInRated;
	return botRefusal(room);
}

export async function openBotPicker(interaction: ButtonInteraction, room: IGameRoom): Promise<void> {
	const refusal = await pickerRefusal(room);
	if (refusal) {
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [refusal] });
		return;
	}
	const current = room.botSeats ?? 0;
	const counts = Array.from({ length: maxBotSeats(room.game) + 1 }, (_, count) => count);
	const select = new StringSelectMenuBuilder()
		.setCustomId(`${GAME_ROOM_SELECT_PREFIX}:${BOT_COUNT_FIELD}:${room.roomId}`)
		.setPlaceholder(gameRoomsCopy.board.botPickerPlaceholder)
		.setMinValues(1)
		.setMaxValues(1)
		.addOptions(
			counts.map((count) => ({
				label: count === 0 ? gameRoomsCopy.board.botOptionNone : gameRoomsCopy.board.botOptionCount(count),
				value: String(count),
				default: count === current,
			}))
		);
	await showPicker(interaction, {
		action: BOT_COUNT_FIELD,
		roomId: room.roomId,
		title: gameRoomsCopy.notices.challenge,
		prompt: gameRoomsCopy.board.botPickerPrompt,
		label: gameRoomsCopy.board.botPickerPlaceholder,
		select,
	});
}

/** The bot count picker's submission, from its modal or its select message: the host's, on a draft, a count the game takes. */
export async function handleBotSelect(interaction: StringSelectMenuInteraction | ModalSubmitInteraction): Promise<void> {
	const [prefix, action, roomId] = interaction.customId.split(":");
	if (!isPickerPrefix(prefix) || action !== BOT_COUNT_FIELD || !roomId) return;
	const guildId = interaction.guildId;
	if (!guildId || !interaction.guild) return;

	const room = await gameRoomStore.findByRoomId(guildId, roomId);
	if (!room || room.status !== "draft") {
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [gameRoomsCopy.board.draftGone] });
		return;
	}
	if (room.hostId !== interaction.user.id) {
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [gameRoomsCopy.board.onlyHostStarts] });
		return;
	}
	const refusal = await pickerRefusal(room);
	if (refusal) {
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [refusal] });
		return;
	}
	// The value is user input whoever built the menu, so it is checked against the counts.
	const count = Number.parseInt(pickedValues(interaction)[0] ?? "", 10);
	if (!Number.isInteger(count) || count < 0 || count > maxBotSeats(room.game)) {
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [gameRoomsCopy.errors.controlRetired] });
		return;
	}

	const updated = await saveBotSeats(interaction, room, { botSeats: count }, gameRoomsCopy.board.botOptionCount(count));
	// The count saved is an answer that belongs to the card, whose bots line the refresh
	// below redraws (owner rule 1, R3-11). The modal's Submit closes through
	// acknowledgeTextModal (R3-6); the select message Discord falls back to becomes the answer.
	if (interaction.isModalSubmit()) await acknowledgeTextModal(interaction);
	else await interaction.update({ content: gameRoomsCopy.board.botsSaved(count), components: [], allowedMentions: { parse: [] } });
	await refreshCard(interaction.guild, updated, cardStateFor(updated, { visibility: updated.visibility, pool: updated.spectatorIds ?? [] }));
}

// ⚠️ THE ONE WRITE BEHIND THE BOT DOOR. Play vs bots and the Casual choice both set a
// draft's bot count here, so a bot sits down only through a host's own press and every
// change of the count is one bot.slot line in 🗒️admin-log, whichever button made it.
async function saveBotSeats(
	interaction: ButtonInteraction | StringSelectMenuInteraction | ModalSubmitInteraction,
	room: IGameRoom,
	patch: { botSeats: number; casual?: boolean },
	detail: string
): Promise<IGameRoom> {
	const updated = (await gameRoomStore.update(room.guildId, room.roomId, patch)) ?? room;
	if ((room.botSeats ?? 0) !== patch.botSeats) {
		adminLog.emitFor(interaction, room.guildId, "bot.slot", {
			subject: gameRoomsCopy.gameLabel(room.game),
			detail,
			game: room.game,
			matchId: room.roomId,
			botCount: patch.botSeats,
			actor: interaction.user.id,
		});
	}
	return updated;
}

// ── Rated or Casual (2026-10 item 254, Arcade 6) ──────────────────────
// What:  the host's choice on a Hold'em, Monopoly or Battleship draft. "on", the card's
//        Casual, fills the empty seats with Dero bots up to BOT_CONSTANTS.CASUAL_TABLE_SEATS;
//        CASUAL_WITHOUT_BOTS (2026-10 item 263 R3-5) is casual with no bot, so a server with
//        bots off can still play an unrated match; "off", Rated, the default, takes every bot
//        away, since a rated match cannot hold one.
// Who:   a card's `casual` toggle (from before the creation modal), the host's alone
//        (HOST_STRICT_ACTIONS), and the creation modal's The match (applySettings).
// Where: the fill goes through saveBotSeats, the write Play vs bots makes, so Casual is
//        not a second bot door: it is the host choosing a number of bots by another
//        button. The badge reads the flag through challengeBadge, and recordMatchRatings
//        refuses to rate a casual row even once people took every bot's seat.

/** The casual choice's value for a casual match with no Dero bot. */
export const CASUAL_WITHOUT_BOTS = "plain";

/**
 * Set a rated game's draft Rated or Casual, its Dero bots with it. Refused only where bots are
 * asked for ("on") and cannot sit (botRefusal): Rated and a casual match without bots seat none.
 * `botCount` is the host's own count from The match (2026-10 item 267, decision 9), saved
 * exactly; without it "on" fills to the casual table, as the card's older Casual toggle did.
 */
export async function applyCasualChoice(interaction: HostPress, room: IGameRoom, choice: string, botCount?: number): Promise<DraftChoice> {
	// The arg is user input like the rest of a customId: anything but the values a card or
	// the creation modal sends is a retired or forged control.
	if (choice !== "on" && choice !== "off" && choice !== CASUAL_WITHOUT_BOTS) return { ok: false, refusal: gameRoomsCopy.errors.controlRetired };
	const wantsBots = choice === "on";
	if (wantsBots) {
		const refusal = await botRefusal(room);
		if (refusal) return { ok: false, refusal };
	}
	// Only a rated game has a match to make casual; botRefusal already said so for "on".
	if (!isRatedGame(room.game)) return { ok: false, refusal: gameRoomsCopy.errors.controlRetired };
	const words = gameRoomsCopy.board.casual;
	const casual = choice !== "off";
	const bots = wantsBots ? casualBotCount(room, botCount) : 0;
	const detail = casual ? words.logFilled(bots) : words.logCleared;
	return { ok: true, room: await saveBotSeats(interaction, room, { casual, botSeats: bots }, detail) };
}

// The bots a casual "on" seats: the host's count from The match, held to the game's limit since
// a count is user input, or the casual table's fill when no count was chosen.
function casualBotCount(room: IGameRoom, botCount: number | undefined): number {
	if (botCount === undefined) return casualBotSeats(room.game, (room.spectatorIds ?? []).length);
	return Math.min(Math.max(0, botCount), maxBotSeats(room.game));
}

export async function chooseCasual(interaction: ButtonInteraction, room: IGameRoom, choice: string): Promise<void> {
	const chosen = await applyCasualChoice(interaction, room, choice);
	if (!chosen.ok) {
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [chosen.refusal] });
		return;
	}
	// The card is the answer: its badge and its settings line change.
	await interaction.deferUpdate();
	await refreshCard(interaction.guild!, chosen.room, cardStateFor(chosen.room, { visibility: chosen.room.visibility, pool: chosen.room.spectatorIds ?? [] }));
}

/**
 * A person came into a Casual draft's pool (Join, the invite picker, or the host
 * accepting a request): each one takes one Dero bot's seat, never more, and a seat never
 * swaps once the match has started (the store's draft filter). `before` is the row as the
 * press read it and `after` the row the pool write returned, so the bots lost are the
 * people gained between the two; a double click gains nobody and costs no bot. Answers
 * the row to draw the card from, with one bot.slot line when a bot left. Dero is the
 * actor, since the joiner pressed Join, not a bot control.
 */
export async function yieldBotSeatsTo(client: Client, before: IGameRoom, after: IGameRoom): Promise<IGameRoom> {
	const gained = (after.spectatorIds ?? []).length - (before.spectatorIds ?? []).length;
	// Every pool add ends here (Join, the invite picker, the host accepting a request), so Dero
	// greets the new challengers in the card's call once, from here (2026-10 item 267, decision 14).
	if (gained > 0 && after.status === "draft") announceChallengers(client, after, false);
	if (!after.casual || after.status !== "draft" || (after.botSeats ?? 0) === 0) return after;
	if (gained <= 0) return after;
	const lowered = await gameRoomStore.lowerBotSeats(after.guildId, after.roomId, (before.botSeats ?? 0) - gained);
	if (!lowered) return after;
	adminLog.emit({
		guild: { id: after.guildId, client },
		kind: "bot.slot",
		actor: { source: "dero" },
		payload: {
			subject: gameRoomsCopy.gameLabel(after.game),
			detail: gameRoomsCopy.board.casual.logSwapped(lowered.botSeats ?? 0),
			game: after.game,
			matchId: after.roomId,
			botCount: lowered.botSeats ?? 0,
		},
	});
	return lowered;
}

// ── the Hold'em buy in on the card (2026-10 item 257 Phase 4a) ────────
// The host's Set the buy in: a modal from the card's button, applied on its Submit. Refused
// honestly on a server with chips off and once anybody has paid, since a payment is for the
// amount it was charged.
export async function openBuyIn(interaction: ButtonInteraction, room: IGameRoom): Promise<void> {
	if (!(await isChipDraft(room))) {
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [gameRoomsCopy.holdem.buyInFreeTable] });
		return;
	}
	if ((room.buyInPaidBy ?? []).length > 0) {
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [gameRoomsCopy.holdem.buyInLocked] });
		return;
	}
	await interaction.showModal(buyInModal(room.roomId, draftBuyInOf(room)));
}

/** The buy in modal's Submit: re-gated and re-read, because a modal is reachable without the button. */
export async function handleBuyInModal(interaction: ModalSubmitInteraction): Promise<void> {
	const [, , roomId] = interaction.customId.split(":");
	const guildId = interaction.guildId;
	if (!guildId || !roomId || !interaction.guild) return;
	const notice = (text: string) => showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [text] });

	const room = await gameRoomStore.findByRoomId(guildId, roomId);
	if (!room || room.game !== "holdem" || room.status !== "draft") return notice(gameRoomsCopy.board.draftGone);
	if (room.hostId !== interaction.user.id) return notice(gameRoomsCopy.board.onlyHostStarts);

	const chosen = await applyDraftBuyIn(room, submittedBuyIn(interaction));
	if (!chosen.ok) return notice(chosen.refusal);
	await interaction.deferUpdate();
	await refreshDraftCard(interaction.guild, chosen.room);
}

/**
 * Set a Hold'em draft's buy in: the one write behind the old card's Set the buy in modal and
 * the creation modal's Buy in (2026-10 item 263 Phase 2a). Refused on a table that plays free
 * (chips off, a network table, a Dero bot seat), for an amount outside the table's bounds or
 * none at all, and once anybody has paid, since a payment is for the amount it was charged.
 */
export async function applyDraftBuyIn(room: IGameRoom, amount: number | null): Promise<DraftChoice> {
	if (!(await isChipDraft(room))) return { ok: false, refusal: gameRoomsCopy.holdem.buyInFreeTable };
	const economy = BOT_CONSTANTS.ECONOMY;
	if (amount === null || !isValidDraftBuyIn(amount)) return { ok: false, refusal: gameRoomsCopy.holdem.buyInInvalid(economy.HOLDEM_MIN_BUY_IN, economy.HOLDEM_MAX_BUY_IN) };
	const updated = await gameRoomStore.setHoldemBuyIn(room.guildId, room.roomId, amount);
	return updated ? { ok: true, room: updated } : { ok: false, refusal: gameRoomsCopy.holdem.buyInLocked };
}

/**
 * Set or clear a ranked Battleship draft's wager from what the host typed (2026-10 item 276,
 * owner decision D10): blank means no wager, so the match plays chip free. Answers null when the
 * Submit asks for the wager already in force. Refused on a match that plays free (a casual card,
 * chips off, a Dero bot), for an amount outside the wager's bounds, and once anybody has paid,
 * since a payment is for the wager it was charged (the store's write matches an empty ledger).
 */
export async function applyDraftWager(room: IGameRoom, typed: string): Promise<DraftChoice | null> {
	const text = typed.trim();
	const amount = text === "" ? null : parseChipAmount(text);
	const { min, max } = stakeBoundsOf("battleship");
	if (text !== "" && amount === null) return { ok: false, refusal: gameRoomsCopy.holdem.wagerInvalid(min, max) };
	if (amount === (room.holdemBuyIn ?? null)) return null;
	if (!(await playsForChips(room))) return { ok: false, refusal: gameRoomsCopy.holdem.wagerFreeMatch };
	if (amount !== null && !isValidDraftBuyIn(amount, "battleship")) return { ok: false, refusal: gameRoomsCopy.holdem.wagerInvalid(min, max) };
	const updated = await gameRoomStore.setHoldemBuyIn(room.guildId, room.roomId, amount);
	return updated ? { ok: true, room: updated } : { ok: false, refusal: gameRoomsCopy.holdem.wagerLocked };
}

// ── cancel ────────────────────────────────────────────────────────────
export async function cancelDraft(interaction: ButtonInteraction, room: IGameRoom): Promise<void> {
	// "archived" rather than a delete: the row is the audit trail, and the partial
	// unique index only counts non-terminal statuses, so archiving is what actually
	// frees the host's slot. Only a row still a draft closes (2026-10 item 276, P1-2): a start
	// countdown that ended a moment ago may have claimed it for play, and then the match stands
	// and nothing is refunded, since the buy ins are its stacks now.
	const closed = await gameRoomStore.archiveDraft(room.guildId, room.roomId);
	if (!closed) {
		await showNotice(interaction, { title: gameRoomsCopy.notices.challenge, sections: [gameRoomsCopy.board.draftGone] });
		return;
	}
	// Everyone who paid the buy in gets it back (item 257 Phase 4a), after the draft is closed,
	// from the ledger as the close left it, so a payment that landed after the press read the card
	// is refunded too.
	await refundAllJoiners(closed);
	await interaction.deferUpdate();
	// The card's voice request goes, and Dero with it only from a call this card started (item 267).
	await releaseCard(interaction.guild!, room.roomId);
	await refreshCard(interaction.guild!, room, cancelledCardState(room));
}

// Cancel's close, for the one room per host confirm (item 15): the same archive that frees
// the slot, with the card redrawn as cancelled in the background, since the confirm still
// has to post the new card inside Discord's three second window.
async function closeDraft(guild: Guild, room: IGameRoom): Promise<boolean> {
	// Draft only, like Call it off (2026-10 item 276, P1-2): a draft its countdown already started
	// is a match now, and its buy ins are stacks at the table.
	const closed = await gameRoomStore.archiveDraft(room.guildId, room.roomId);
	if (!closed) return false;
	await refundAllJoiners(closed);
	void releaseCard(guild, room.roomId);
	void refreshCard(guild, room, cancelledCardState(room)).catch((error: unknown) =>
		console.error("[game-rooms] the replaced draft's card did not redraw", { guildId: room.guildId, roomId: room.roomId, error })
	);
	return true;
}

const cancelledCardState = (room: IGameRoom) => cardStateFor(room, { visibility: room.visibility, cancelled: true });

export const challengeBoard = {
	offerChallengeDraft,
	confirmChallengeDraft,
	openSettingsEditor,
	confirmSettingsEdit,
	confirmStartMatch,
	chooseVisibility,
	openInvitePicker,
	handleInviteSelect,
	joinChallenge,
	acceptBuyIn,
	startMatch,
	handleOpponentSelect,
	cancelDraft,
	rematchFromRoom,
	chooseDraftSetting,
	playDero,
	openBotPicker,
	handleBotSelect,
	chooseCasual,
	openBuyIn,
	handleBuyInModal,
};
