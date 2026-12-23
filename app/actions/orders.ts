"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { requireOpsAccess, requireRole } from "@/lib/auth";
import { nextWhatsAppOrderNumber } from "@/lib/orderNumber";
import { createUniqueTrackingToken } from "@/lib/trackingToken";
import { savePhoto } from "@/lib/photos";
import { locateOrder, locateOrderInBackground } from "@/lib/orderLocation";
import { allBouquetsPhotographed } from "@/lib/bouquetPhotos";
import { ACTIVE_STATUSES, ORDER_STATUSES, type OrderStatus } from "@/lib/status";
import {
  deliveryTimeSlotForDeadline,
  formatDubaiDateTime,
  fromDatetimeLocalValue,
  snapDeadlineToWindowEnd,
} from "@/lib/date";
import { logStatus } from "@/lib/statusLog";
import { assertCanAttachCourier, shouldPromoteOnAttach } from "@/lib/dispatchReady";

export async function createOrderAction(formData: FormData) {
  const session = await requireOpsAccess();

  const senderName = String(formData.get("senderName") ?? "").trim() || null;
  const senderPhone = String(formData.get("senderPhone") ?? "").trim() || null;
  const bouquetName = String(formData.get("bouquetName") ?? "").trim() || null;
  const recipientName = String(formData.get("recipientName") ?? "").trim();
  const recipientPhone = String(formData.get("recipientPhone") ?? "").trim();
  const deliveryAddress = String(formData.get("deliveryAddress") ?? "").trim();
  const deliveryArea = String(formData.get("deliveryArea") ?? "").trim() || null;
  const mapsLink = String(formData.get("mapsLink") ?? "").trim() || null;
  const cardMessage = String(formData.get("cardMessage") ?? "").trim() || null;
  const occasion = String(formData.get("occasion") ?? "").trim() || null;
  const notes = String(formData.get("notes") ?? "").trim() || null;
  const deadlineRaw = String(formData.get("deadlineAt") ?? "");
  const typedDeadline = deadlineRaw ? fromDatetimeLocalValue(deadlineRaw) : null;
  // Staff type a time inside the window they mean ("4:00 PM" for a
  // 3:00 PM - 6:00 PM delivery), but the customer was promised the window, so
  // the deadline is its end — see snapDeadlineToWindowEnd.
  const deadlineAt = typedDeadline ? snapDeadlineToWindowEnd(typedDeadline) : null;
  const deliveryTimeSlot = deadlineAt ? deliveryTimeSlotForDeadline(deadlineAt) : null;

  if (!recipientName || !recipientPhone || !deliveryAddress) {
    throw new Error("Recipient name, phone, and address are required.");
  }

  const orderNumber = await nextWhatsAppOrderNumber();

  const order = await db.order.create({
    data: {
      orderNumber,
      trackingToken: await createUniqueTrackingToken(),
      source: "WHATSAPP",
      status: "NEW",
      senderName,
      senderPhone,
      bouquetName,
      recipientName,
      recipientPhone,
      deliveryAddress,
      deliveryArea,
      mapsLink,
      cardMessage,
      occasion,
      notes,
      deadlineAt,
      deliveryTimeSlot,
    },
  });

  const referenceImage = formData.get("referenceImage");
  if (referenceImage instanceof File && referenceImage.size > 0) {
    const url = await savePhoto(order.id, "REFERENCE", referenceImage);
    await db.order.update({ where: { id: order.id }, data: { referenceImageUrl: url } });
  }

  await logStatus(order.id, null, "NEW", session.employeeId);

  // Place it on the map in the background — this is a round trip to Google
  // and must not make Operations wait, nor stop the order being created.
  locateOrderInBackground(order);

  revalidatePath("/ops");
  redirect(`/ops/orders/${order.id}`);
}

/** Lets Operations fix a typo'd address, etc. after the fact. */
export async function updateOrderAction(orderId: string, formData: FormData) {
  await requireOpsAccess();

  const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });

  const senderName = String(formData.get("senderName") ?? "").trim() || null;
  const senderPhone = String(formData.get("senderPhone") ?? "").trim() || null;
  const bouquetName = String(formData.get("bouquetName") ?? "").trim() || null;
  const recipientName = String(formData.get("recipientName") ?? "").trim();
  const recipientPhone = String(formData.get("recipientPhone") ?? "").trim();
  const deliveryAddress = String(formData.get("deliveryAddress") ?? "").trim();
  const deliveryArea = String(formData.get("deliveryArea") ?? "").trim() || null;
  const cardMessage = String(formData.get("cardMessage") ?? "").trim() || null;
  const occasion = String(formData.get("occasion") ?? "").trim() || null;
  const notes = String(formData.get("notes") ?? "").trim() || null;
  const deadlineRaw = String(formData.get("deadlineAt") ?? "");
  const typedDeadline = deadlineRaw ? fromDatetimeLocalValue(deadlineRaw) : null;
  const deadlineAt = typedDeadline ? snapDeadlineToWindowEnd(typedDeadline) : null;
  // Only re-derive the slot when the deadline actually moved off its
  // previous value — recomputing it on every incidental edit (a typo'd
  // address, say) would reclassify orders sitting exactly on a Shopify
  // window boundary into the adjacent slot.
  //
  // deliveryTimeSlotForDeadline, not deliveryTimeSlotFor: deadlineAt is a
  // window's *end* everywhere else in the app, and deliveryTimeSlotFor
  // answers "which window contains this time". Typing 3:00 PM therefore
  // labelled the order "3:00 PM - 6:00 PM" while leaving the deadline at
  // 3:00 PM — the start of the window shown — so it went overdue on
  // Operations' screen the moment it was saved and counted late in every
  // on-time figure, three hours before the promise it displayed. 751
  // orders were carrying that gap.
  const deliveryTimeSlot =
    deadlineAt && deadlineAt.getTime() !== order.deadlineAt?.getTime()
      ? deliveryTimeSlotForDeadline(deadlineAt)
      : deadlineAt
        ? order.deliveryTimeSlot
        : null;

  if (!recipientName || !recipientPhone || !deliveryAddress) {
    throw new Error("Recipient name, phone, and address are required.");
  }

  const addressChanged =
    deliveryAddress !== order.deliveryAddress || deliveryArea !== order.deliveryArea;

  await db.order.update({
    where: { id: orderId },
    data: {
      senderName,
      senderPhone,
      bouquetName,
      recipientName,
      recipientPhone,
      deliveryAddress,
      deliveryArea,
      cardMessage,
      occasion,
      notes,
      deadlineAt,
      deliveryTimeSlot,
      // Marks this order as staff-corrected — see the field's schema
      // comment. Without it, a routine Shopify webhook redelivery days
      // later silently overwrites whatever was just fixed here.
      editedByOps: true,
    },
  });

  // A corrected address makes the old coordinates wrong, not stale — and a
  // wrong point is worse than none, because it routes and pays as if it were
  // right. Place it again from scratch.
  if (addressChanged) {
    locateOrderInBackground({ id: orderId, mapsLink: order.mapsLink, deliveryAddress, deliveryArea });
  }

  revalidatePath("/ops");
  revalidatePath(`/ops/orders/${orderId}`);
  revalidatePath(`/track/${encodeURIComponent(order.trackingToken)}`);
  redirect(`/ops/orders/${orderId}`);
}

/**
 * Quick, dedicated reschedule — customers sometimes ask to move their
 * delivery to a different day. Deliberately separate from
 * updateOrderAction (which requires re-submitting every field) so this is
 * a two-field, low-friction action, and leaves a timeline entry so the
 * team can see a reschedule happened instead of the deadline silently
 * changing.
 */
export async function rescheduleOrderAction(orderId: string, formData: FormData) {
  const session = await requireOpsAccess();

  const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });

  const deadlineRaw = String(formData.get("deadlineAt") ?? "");
  const typedDeadline = deadlineRaw ? fromDatetimeLocalValue(deadlineRaw) : null;
  if (!typedDeadline) throw new Error("Choose a new delivery date and time.");
  const deadlineAt = snapDeadlineToWindowEnd(typedDeadline);
  const deliveryTimeSlot = deliveryTimeSlotForDeadline(deadlineAt);

  await db.order.update({ where: { id: orderId }, data: { deadlineAt, deliveryTimeSlot, editedByOps: true } });
  await db.statusEvent.create({
    data: {
      orderId,
      fromStatus: null,
      toStatus: `Rescheduled to ${formatDubaiDateTime(deadlineAt)}`,
      employeeId: session.employeeId,
    },
  });

  revalidatePath("/ops");
  revalidatePath(`/ops/orders/${orderId}`);
  revalidatePath(`/track/${encodeURIComponent(order.trackingToken)}`);
}

/**
 * Set from the order card, right next to florist/driver assignment — Maps
 * links usually come in after the fact (recipient shares their pin over
 * WhatsApp), not at order creation.
 */
export async function updateMapsLinkAction(orderId: string, formData: FormData) {
  await requireOpsAccess();

  const mapsLink = String(formData.get("mapsLink") ?? "").trim() || null;

  const order = await db.order.update({ where: { id: orderId }, data: { mapsLink } });

  // Awaited, not backgrounded: someone has just pasted a pin and is looking
  // at the screen to see whether it took. A pin read from a long Maps URL
  // needs no network at all; only a shortened link does.
  await locateOrder(order);

  revalidatePath("/ops");
  revalidatePath(`/ops/orders/${orderId}`);
}

export async function assignFloristAction(orderId: string, floristId: string) {
  const session = await requireRole("OPERATIONS");

  const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
  if (order.status !== "NEW" && order.status !== "ASSIGNED_FLORIST") {
    throw new Error("This order has already moved past the florist stage.");
  }

  await db.order.update({
    where: { id: orderId },
    data: { floristId, status: "ASSIGNED_FLORIST" },
  });

  if (order.status !== "ASSIGNED_FLORIST") {
    await logStatus(orderId, order.status, "ASSIGNED_FLORIST", session.employeeId);
  }

  revalidatePath("/ops");
  revalidatePath(`/ops/orders/${orderId}`);
  revalidatePath("/florist");
}

/**
 * A driver can be lined up from the moment the order exists — Operations
 * books transport while the florist is still working rather than starting the
 * search afterwards. What that must not do is move the order: see
 * lib/dispatchReady.ts for why the status stays put until the bouquet is
 * ready and approved.
 */
function assertCanDispatch(order: { status: string }) {
  assertCanAttachCourier(order);
}

/** Assigns one of your own PIN-login drivers. */
export async function assignDriverAction(orderId: string, driverId: string) {
  const session = await requireRole("OPERATIONS");

  const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
  assertCanDispatch(order);

  const promote = shouldPromoteOnAttach(order);

  await db.order.update({
    where: { id: orderId },
    data: {
      driverId,
      externalDriverName: null,
      externalDriverPhone: null,
      ...(promote ? { status: "ASSIGNED_DRIVER" } : {}),
    },
  });

  if (promote && order.status !== "ASSIGNED_DRIVER") {
    await logStatus(orderId, order.status, "ASSIGNED_DRIVER", session.employeeId);
  }

  revalidatePath("/ops");
  revalidatePath(`/ops/orders/${orderId}`);
  revalidatePath("/driver");
}

/**
 * Assigns an outside courier who has no account — Operations shares the
 * /deliver/[id] link with them (WhatsApp, SMS, whatever) instead.
 */
export async function assignExternalDriverAction(orderId: string, formData: FormData) {
  const session = await requireRole("OPERATIONS");

  const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
  assertCanDispatch(order);

  const name = String(formData.get("externalDriverName") ?? "").trim();
  const phone = String(formData.get("externalDriverPhone") ?? "").trim();
  if (!name) throw new Error("Enter the courier's name.");
  if (!phone) throw new Error("Enter the courier's phone number — you'll need it to reach them.");

  const promote = shouldPromoteOnAttach(order);

  await db.order.update({
    where: { id: orderId },
    data: {
      driverId: null,
      externalDriverName: name,
      externalDriverPhone: phone,
      ...(promote ? { status: "ASSIGNED_DRIVER" } : {}),
    },
  });

  if (promote && order.status !== "ASSIGNED_DRIVER") {
    await logStatus(orderId, order.status, "ASSIGNED_DRIVER", session.employeeId);
  }

  revalidatePath("/ops");
  revalidatePath(`/ops/orders/${orderId}`);
}

/** Fills in an outside courier's phone after the fact — assigned before this was required, or typo'd. */
export async function updateExternalDriverPhoneAction(orderId: string, formData: FormData) {
  await requireRole("OPERATIONS");

  const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
  if (!order.externalDriverName) {
    throw new Error("This order doesn't have an outside courier assigned.");
  }

  const phone = String(formData.get("externalDriverPhone") ?? "").trim();
  if (!phone) throw new Error("Enter a phone number.");

  await db.order.update({ where: { id: orderId }, data: { externalDriverPhone: phone } });

  revalidatePath("/ops");
  revalidatePath(`/ops/orders/${orderId}`);
}

/**
 * Corrects an outside courier's name and/or phone after they're already
 * assigned — a typo, or Operations got the wrong number. Only this order's
 * record, since outside couriers don't have a shared Employee profile.
 */
export async function updateExternalDriverAction(orderId: string, formData: FormData) {
  await requireRole("OPERATIONS");

  const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
  if (!order.externalDriverName) {
    throw new Error("This order doesn't have an outside courier assigned.");
  }

  const name = String(formData.get("name") ?? "").trim();
  const phone = String(formData.get("phone") ?? "").trim();
  if (!name) throw new Error("Enter their name.");
  if (!phone) throw new Error("Enter their phone number.");

  await db.order.update({
    where: { id: orderId },
    data: { externalDriverName: name, externalDriverPhone: phone },
  });

  revalidatePath("/ops");
  revalidatePath(`/ops/orders/${orderId}`);
  revalidatePath(`/track/${encodeURIComponent(order.trackingToken)}`);
}

export async function cancelOrderAction(orderId: string) {
  const session = await requireRole("OPERATIONS");
  const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });

  // The UI hides Cancel once an order is finished, but a page left open while
  // the driver delivers would otherwise still post it — flipping a delivered
  // order to CANCELLED and telling the customer, on their tracking link, that
  // the flowers they already received were cancelled.
  if (order.status === "DELIVERED" || order.status === "CANCELLED") {
    throw new Error(`This order is already ${order.status.toLowerCase()}.`);
  }

  await db.order.update({ where: { id: orderId }, data: { status: "CANCELLED" } });
  await logStatus(orderId, order.status, "CANCELLED", session.employeeId);

  revalidatePath("/ops");
  revalidatePath("/florist");
  revalidatePath("/driver");
  revalidatePath(`/ops/orders/${orderId}`);
  revalidatePath(`/track/${encodeURIComponent(order.trackingToken)}`);
}

/**
 * The florist's whole job in one press: the bouquet is made, hand it over.
 *
 * Photographing it is Operations' job now — florists' phone photos weren't
 * good enough to put in front of a customer — so this asks the florist for
 * nothing but the tap, and parks the order in AWAITING_PHOTO for Operations
 * to pick up (opsAddBouquetPhotoAction). Deliberately nothing
 * customer-facing happens here: no photo, no "your bouquet is ready" email,
 * and no jump to ASSIGNED_DRIVER, because none of those are true until
 * there's a photo. The customer's tracking page still reads "your florist is
 * putting it together" throughout (see customerFacingStatus).
 */
export async function markReadyAction(orderId: string) {
  const session = await requireRole("FLORIST");

  const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
  if (order.floristId !== session.employeeId) {
    throw new Error("This order isn't assigned to you.");
  }
  if (order.status !== "ASSIGNED_FLORIST") {
    throw new Error("This order isn't waiting on you.");
  }

  // Customer approval was removed: the shop was not in practice able to wait
  // out a 15-minute window on every order, so a ready bouquet is simply
  // ready. The approval columns stay in the schema holding the record of
  // orders that did go through review, and nothing writes PENDING any more.
  await db.order.update({
    where: { id: orderId },
    data: {
      status: "AWAITING_PHOTO",
      approvalStatus: "APPROVED",
      approvalDeadline: null,
      changeRequestNote: null,
    },
  });
  await logStatus(orderId, order.status, "AWAITING_PHOTO", session.employeeId);

  // No /track revalidation: the customer-visible stage hasn't changed.
  revalidatePath("/florist");
  revalidatePath("/ops");
  revalidatePath(`/ops/orders/${orderId}`);
  redirect("/florist");
}

/**
 * Operations photographs one of the order's products.
 *
 * A four-item order is four separate bouquets and gets four separate
 * photos, so this takes the line it's a photo of. The order only becomes
 * READY once every line has one: READY is what emails the customer and
 * reveals the photos, and a four-item order emailed after the first shot
 * would show the customer three gaps.
 *
 * `orderItemId` is null for orders placed before line items existed — those
 * have a single unnamed slot, and the first photo completes them, exactly as
 * before.
 */
export async function opsAddBouquetPhotoAction(
  orderId: string,
  orderItemId: string | null,
  formData: FormData
) {
  const session = await requireRole("OPERATIONS");

  const order = await db.order.findUniqueOrThrow({
    where: { id: orderId },
    include: { items: true, photos: { orderBy: { createdAt: "desc" } } },
  });
  if (order.status !== "AWAITING_PHOTO") {
    throw new Error("This order isn't waiting for a bouquet photo.");
  }
  // Guards against a stale page posting a line that belongs to another order.
  if (orderItemId && !order.items.some((item) => item.id === orderItemId)) {
    throw new Error("That product isn't on this order.");
  }

  const photo = formData.get("photo");
  if (!(photo instanceof File) || photo.size === 0) {
    throw new Error("A bouquet photo is required.");
  }

  const url = await savePhoto(orderId, "BOUQUET", photo);
  const saved = await db.photo.create({
    data: { orderId, orderItemId, type: "BOUQUET", url },
  });

  revalidatePath("/ops");
  revalidatePath(`/ops/orders/${orderId}`);

  // Anything still unphotographed keeps the order where it is — nothing
  // customer-facing happens until the set is complete.
  const complete = allBouquetsPhotographed({
    ...order,
    photos: [{ ...saved, orderItemId }, ...order.photos],
  });
  if (!complete) return;

  // If Operations already lined up a driver or a Slider rider, the photos
  // were the last thing the order was waiting on, so it goes straight to
  // waiting for pickup and lands in the driver's queue without anyone
  // pressing anything.
  const courierAttached = Boolean(
    order.driverId || order.externalDriverName || order.sliderOrderNumber
  );
  const nextStatus = courierAttached ? "ASSIGNED_DRIVER" : "READY";

  await db.order.update({ where: { id: orderId }, data: { status: nextStatus } });
  // The order really did become ready, so log that first even when a waiting
  // courier sends it straight on to ASSIGNED_DRIVER. Skipping it would drop
  // the "your bouquet is ready" email (logStatus only fires Klaviyo on READY
  // and DELIVERED) and leave a hole in the customer's tracking timeline.
  if (nextStatus !== "READY") {
    await logStatus(orderId, "AWAITING_PHOTO", "READY", session.employeeId);
    await logStatus(orderId, "READY", nextStatus, session.employeeId);
  } else {
    await logStatus(orderId, "AWAITING_PHOTO", nextStatus, session.employeeId);
  }

  revalidatePath("/florist");
  revalidatePath(`/florist/orders/${orderId}`);
  revalidatePath("/driver");
  revalidatePath("/ops");
  revalidatePath(`/ops/orders/${orderId}`);
  revalidatePath(`/track/${encodeURIComponent(order.trackingToken)}`);
}

/**
 * Lets the florist swap in a better bouquet photo after already marking the
 * order ready — a blurry or badly-lit first shot shouldn't need Operations
 * to fix. Available for as long as the order is still active and past the
 * "with florist" step (that's the normal mark-ready flow instead); photo
 * history in the Photo table means this just adds a newer row, and every
 * page that shows the bouquet photo already picks the most recent one.
 */
export async function retakeBouquetPhotoAction(orderId: string, formData: FormData) {
  const session = await requireRole("FLORIST");

  const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
  if (order.floristId !== session.employeeId) {
    throw new Error("This order isn't assigned to you.");
  }
  // AWAITING_PHOTO has no photo yet either — that first one is Operations'
  // to take, and a florist adding one here would leave a photo attached to
  // an order still sitting in Operations' queue.
  if (
    order.status === "ASSIGNED_FLORIST" ||
    order.status === "AWAITING_PHOTO" ||
    !ACTIVE_STATUSES.includes(order.status as OrderStatus)
  ) {
    throw new Error("This order's bouquet photo can no longer be changed.");
  }
  // Orders with line items have one photo per product, and this form can't
  // say which product it's replacing — the photo would attach to nothing and
  // simply never appear. Operations replaces those from the order page.
  if (await db.orderItem.count({ where: { orderId } })) {
    throw new Error("Ask Operations to replace the photo for this order.");
  }

  const photo = formData.get("photo");
  if (!(photo instanceof File) || photo.size === 0) {
    throw new Error("Choose a new photo.");
  }

  const url = await savePhoto(orderId, "BOUQUET", photo);
  await db.photo.create({ data: { orderId, type: "BOUQUET", url } });
  await db.statusEvent.create({
    data: { orderId, fromStatus: null, toStatus: "Bouquet photo retaken", employeeId: session.employeeId },
  });

  revalidatePath("/florist");
  revalidatePath(`/florist/orders/${orderId}`);
  revalidatePath("/driver");
  revalidatePath(`/driver/orders/${orderId}`);
  revalidatePath("/ops");
  revalidatePath(`/ops/orders/${orderId}`);
  revalidatePath(`/track/${encodeURIComponent(order.trackingToken)}`);
}

/**
 * Operations override for the bouquet photo — same idea as
 * retakeBouquetPhotoAction, but works on any order regardless of who's
 * assigned or what stage it's at, since Ops already has full override
 * authority elsewhere (see opsSetStatusAction).
 */
export async function opsReplaceBouquetPhotoAction(
  orderId: string,
  orderItemId: string | null,
  formData: FormData
) {
  const session = await requireRole("OPERATIONS");

  const order = await db.order.findUniqueOrThrow({
    where: { id: orderId },
    include: { items: true },
  });
  if (orderItemId && !order.items.some((item) => item.id === orderItemId)) {
    throw new Error("That product isn't on this order.");
  }
  // AWAITING_PHOTO is the first photo, not a replacement — it's what moves
  // the order to READY, so it goes through opsAddBouquetPhotoAction instead.
  if (
    order.status === "NEW" ||
    order.status === "ASSIGNED_FLORIST" ||
    order.status === "AWAITING_PHOTO"
  ) {
    throw new Error("This order doesn't have a bouquet photo yet.");
  }

  const photo = formData.get("photo");
  if (!(photo instanceof File) || photo.size === 0) {
    throw new Error("Choose a new photo.");
  }

  const url = await savePhoto(orderId, "BOUQUET", photo);
  await db.photo.create({ data: { orderId, orderItemId, type: "BOUQUET", url } });
  const itemName = order.items.find((item) => item.id === orderItemId)?.name;
  await db.statusEvent.create({
    data: {
      orderId,
      fromStatus: null,
      toStatus: itemName
        ? `Photo replaced by Operations — ${itemName}`
        : "Bouquet photo replaced by Operations",
      employeeId: session.employeeId,
    },
  });

  revalidatePath("/florist");
  revalidatePath(`/florist/orders/${orderId}`);
  revalidatePath("/driver");
  revalidatePath(`/driver/orders/${orderId}`);
  revalidatePath("/ops");
  revalidatePath(`/ops/orders/${orderId}`);
  revalidatePath(`/track/${encodeURIComponent(order.trackingToken)}`);
}

/**
 * Public — invoked from the customer's tracking link, no employee session.
 * The order id itself is the capability token here, same trust model as the
 * rest of the tracking page (an unguessable id embedded in a link only the
 * recipient has).
 */
async function doMarkOutForDelivery(order: { id: string; status: string }, employeeId: string | null) {
  if (order.status !== "ASSIGNED_DRIVER") {
    throw new Error("This order isn't waiting for pickup.");
  }
  await db.order.update({ where: { id: order.id }, data: { status: "OUT_FOR_DELIVERY" } });
  await logStatus(order.id, order.status, "OUT_FOR_DELIVERY", employeeId);

  revalidatePath("/driver");
  revalidatePath("/ops");
  revalidatePath(`/ops/orders/${order.id}`);
  revalidatePath(`/deliver/${order.id}`);
}

async function doMarkDelivered(order: { id: string; status: string }, photo: File, employeeId: string | null) {
  if (order.status !== "OUT_FOR_DELIVERY") {
    throw new Error("This order isn't out for delivery.");
  }
  const url = await savePhoto(order.id, "DELIVERY", photo);

  await db.$transaction([
    db.photo.create({ data: { orderId: order.id, type: "DELIVERY", url } }),
    db.order.update({ where: { id: order.id }, data: { status: "DELIVERED" } }),
  ]);
  // logStatus writes the cost row — see lib/statusLog. Deliberately not
  // called here as well: this function is only three of the five ways an
  // order reaches DELIVERED, and pricing it from the one place they all
  // share is what stops the other two being forgotten again.
  await logStatus(order.id, order.status, "DELIVERED", employeeId);

  revalidatePath("/driver");
  revalidatePath("/ops");
  revalidatePath(`/ops/orders/${order.id}`);
  revalidatePath(`/deliver/${order.id}`);
}

function reasonFromFormData(formData: FormData): string {
  const preset = String(formData.get("reason") ?? "").trim();
  const note = String(formData.get("reasonNote") ?? "").trim();
  return preset === "Other" && note ? note : preset || "No reason given";
}

async function doMarkFailed(
  order: { id: string; status: string },
  reason: string,
  employeeId: string | null
) {
  if (order.status !== "OUT_FOR_DELIVERY") {
    throw new Error("This order isn't out for delivery.");
  }
  await db.order.update({
    where: { id: order.id },
    data: { status: "FAILED_DELIVERY", deliveryFailureReason: reason },
  });
  await logStatus(order.id, order.status, "FAILED_DELIVERY", employeeId);

  revalidatePath("/driver");
  revalidatePath("/ops");
  revalidatePath(`/ops/orders/${order.id}`);
  revalidatePath(`/deliver/${order.id}`);
}

export async function markFailedAction(orderId: string, formData: FormData) {
  const session = await requireRole("DRIVER");
  const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
  if (order.driverId !== session.employeeId) {
    throw new Error("This order isn't assigned to you.");
  }
  await doMarkFailed(order, reasonFromFormData(formData), session.employeeId);
  redirect("/driver");
}

/** Public — see publicMarkOutForDeliveryAction/publicMarkDeliveredAction. */
export async function publicMarkFailedAction(orderId: string, formData: FormData) {
  const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
  if (!handedToOutsideCourier(order)) return;
  if (order.status !== "OUT_FOR_DELIVERY") return;
  await doMarkFailed(order, reasonFromFormData(formData), null);
}

/** Operations marking a failed delivery on a driver's behalf. */
export async function opsMarkFailedAction(orderId: string, formData: FormData) {
  const session = await requireRole("OPERATIONS");
  const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
  await doMarkFailed(order, reasonFromFormData(formData), session.employeeId);
}

/**
 * Operations-only escape hatch: move an order straight to any status,
 * bypassing the normal state-machine guards above. For recovering from
 * mistakes (wrong cancel, wrong "delivered") and re-dispatching failed
 * deliveries without forcing a specific path back through the flow.
 */
export async function opsSetStatusAction(orderId: string, formData: FormData) {
  const session = await requireRole("OPERATIONS");

  const newStatus = String(formData.get("status") ?? "");
  if (!ORDER_STATUSES.includes(newStatus as OrderStatus)) {
    throw new Error("Invalid status.");
  }

  const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
  if (order.status === newStatus) return;

  await db.order.update({
    where: { id: orderId },
    data: {
      status: newStatus,
      ...(newStatus !== "FAILED_DELIVERY" ? { deliveryFailureReason: null } : {}),
    },
  });
  await logStatus(orderId, order.status, newStatus as OrderStatus, session.employeeId);

  revalidatePath("/ops");
  revalidatePath(`/ops/orders/${orderId}`);
  revalidatePath("/florist");
  revalidatePath("/driver");
  revalidatePath(`/deliver/${orderId}`);
  revalidatePath(`/track/${encodeURIComponent(order.trackingToken)}`);
}

export async function markOutForDeliveryAction(orderId: string) {
  const session = await requireRole("DRIVER");
  const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
  if (order.driverId !== session.employeeId) {
    throw new Error("This order isn't assigned to you.");
  }
  await doMarkOutForDelivery(order, session.employeeId);
}

export async function markDeliveredAction(orderId: string, formData: FormData) {
  const session = await requireRole("DRIVER");
  const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
  if (order.driverId !== session.employeeId) {
    throw new Error("This order isn't assigned to you.");
  }
  const photo = formData.get("photo");
  if (!(photo instanceof File) || photo.size === 0) {
    throw new Error("A delivery photo is required to mark this order delivered.");
  }
  await doMarkDelivered(order, photo, session.employeeId);
  redirect("/driver");
}

/**
 * Same idea as retakeBouquetPhotoAction, for the delivery proof photo —
 * available once the order is DELIVERED, since that's the only point the
 * photo exists.
 */
export async function retakeDeliveryPhotoAction(orderId: string, formData: FormData) {
  const session = await requireRole("DRIVER");

  const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
  if (order.driverId !== session.employeeId) {
    throw new Error("This order isn't assigned to you.");
  }
  if (order.status !== "DELIVERED") {
    throw new Error("This order's delivery photo can no longer be changed.");
  }

  const photo = formData.get("photo");
  if (!(photo instanceof File) || photo.size === 0) {
    throw new Error("Choose a new photo.");
  }

  const url = await savePhoto(orderId, "DELIVERY", photo);
  await db.photo.create({ data: { orderId, type: "DELIVERY", url } });
  await db.statusEvent.create({
    data: { orderId, fromStatus: null, toStatus: "Delivery photo retaken", employeeId: session.employeeId },
  });

  revalidatePath("/driver");
  revalidatePath(`/driver/orders/${orderId}`);
  revalidatePath("/ops");
  revalidatePath(`/ops/orders/${orderId}`);
  revalidatePath(`/track/${encodeURIComponent(order.trackingToken)}`);
}

/**
 * The /deliver/[id] link is only ever sent to an outside courier Operations
 * attached by hand. A team driver signs in with a PIN and a Slider rider
 * works in Slider's own app, so for those orders the link's actions must do
 * nothing — otherwise anyone who learns an order id could drive someone
 * else's live delivery to "delivered" with a photo of their choosing.
 */
function handedToOutsideCourier(order: { externalDriverName: string | null; driverId: string | null; sliderOrderNumber: string | null }) {
  return Boolean(order.externalDriverName) && !order.driverId && !order.sliderOrderNumber;
}

/**
 * Public — invoked from the /deliver/[id] link Operations sends an outside
 * courier. The order id is the capability token, same trust model as the
 * customer tracking link. Fails silently (rather than throwing) so a stray
 * double-tap from someone with no session never surfaces an error page.
 */
export async function publicMarkOutForDeliveryAction(orderId: string) {
  const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
  if (!handedToOutsideCourier(order)) return;
  if (order.status !== "ASSIGNED_DRIVER") return;
  await doMarkOutForDelivery(order, null);
}

/** Public — see publicMarkOutForDeliveryAction. */
export async function publicMarkDeliveredAction(orderId: string, formData: FormData) {
  const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
  if (!handedToOutsideCourier(order)) return;
  if (order.status !== "OUT_FOR_DELIVERY") return;
  const photo = formData.get("photo");
  if (!(photo instanceof File) || photo.size === 0) return;
  await doMarkDelivered(order, photo, null);
}

/** Operations updating a delivery on a driver's behalf — team or outside courier. */
export async function opsMarkOutForDeliveryAction(orderId: string) {
  const session = await requireRole("OPERATIONS");
  const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
  await doMarkOutForDelivery(order, session.employeeId);
}

/** Operations — see opsMarkOutForDeliveryAction. */
export async function opsMarkDeliveredAction(orderId: string, formData: FormData) {
  const session = await requireRole("OPERATIONS");
  const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
  const photo = formData.get("photo");
  if (!(photo instanceof File) || photo.size === 0) {
    throw new Error("A delivery photo is required to mark this order delivered.");
  }
  await doMarkDelivered(order, photo, session.employeeId);
}
