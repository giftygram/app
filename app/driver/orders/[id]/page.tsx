import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { db } from "@/lib/db";
import { requireRole } from "@/lib/auth";
import {
  markDeliveredAction,
  markFailedAction,
  markOutForDeliveryAction,
  retakeDeliveryPhotoAction,
} from "@/app/actions/orders";
import { PhotoActionForm } from "@/components/photo-action-form";
import { RetakePhotoForm } from "@/components/retake-photo-form";
import { SubmitButton } from "@/components/submit-button";
import { MarkFailedForm } from "@/components/mark-failed-form";
import { StatusChip } from "@/components/status-chip";
import { bouquetPhotoUrls } from "@/lib/bouquetPhotos";
import { DeliveryEarning } from "@/components/delivery-earning";
import { ContactActions } from "@/components/contact-actions";
import { ZoomablePhoto } from "@/components/zoomable-photo";
import type { OrderStatus } from "@/lib/status";
import { DRIVER_PICKUP_MESSAGE } from "@/lib/whatsapp";
import { DriverPinForm } from "@/components/driver-pin-form";
import { setOrderPinAction } from "@/app/actions/location";
import { isRoutablePrecision } from "@/lib/geocode";

export default async function DriverOrderPage(props: PageProps<"/driver/orders/[id]">) {
  const session = await requireRole("DRIVER");
  const { id } = await props.params;

  const order = await db.order.findUnique({
    where: { id },
    include: {
      items: { orderBy: { position: "asc" } },
      photos: { orderBy: { createdAt: "desc" } },
    },
  });
  if (!order) notFound();
  if (order.driverId !== session.employeeId) redirect("/driver");

  // "Has a pin" means one good enough to drive and price against. An
  // APPROXIMATE geocode is the middle of an emirate: it looks like a
  // location and is no use at a door, so the form opens itself for those
  // rather than waiting to be asked.
  const hasUsablePin =
    order.latitude !== null &&
    order.longitude !== null &&
    isRoutablePrecision(order.locationPrecision);

  const bouquetPhotos = bouquetPhotoUrls(order);
  const deliveryPhoto = order.photos.find((p) => p.type === "DELIVERY");

  return (
    <div className="flex flex-col gap-6">
      <Link href="/driver" className="text-sm text-muted hover:text-foreground">
        ← Back to my deliveries
      </Link>

      <div className="flex items-center justify-between gap-2">
        <h2 className="font-mono text-lg font-semibold text-foreground">{order.orderNumber}</h2>
        <StatusChip status={order.status as OrderStatus} />
      </div>

      {bouquetPhotos.length > 0 && (
        <div className="flex flex-col gap-3">
          {bouquetPhotos.map((url) => (
            <ZoomablePhoto key={url} src={url} alt="Bouquet for this order" />
          ))}
          <p className="text-xs text-muted text-center">
            {bouquetPhotos.length > 1
              ? `This order is ${bouquetPhotos.length} items — collect all of them`
              : "This is the bouquet for this order"}
          </p>
        </div>
      )}

      <DeliveryEarning soloDistanceM={order.soloDistanceM} />

      <div className="rounded-2xl border border-line bg-surface p-4 flex flex-col gap-3">
        <Row label="Recipient" value={order.recipientName} />
        <Row label="Phone" value={order.recipientPhone} />
        <Row label="Address" value={order.deliveryAddress} />
        {order.deliveryArea && <Row label="Area" value={order.deliveryArea} />}
      </div>

      <ContactActions
        phone={order.recipientPhone}
        whatsappMessage={DRIVER_PICKUP_MESSAGE}
        mapsLink={order.mapsLink}
      />

      <DriverPinForm
        orderId={order.id}
        action={setOrderPinAction}
        hasPin={hasUsablePin}
        pinLabel={order.locationLabel}
      />

      {order.status === "ASSIGNED_DRIVER" && (
        <form action={markOutForDeliveryAction.bind(null, order.id)}>
          <SubmitButton
            pendingText="Updating…"
            className="w-full rounded-xl bg-brand text-brand-ink font-semibold py-3.5 hover:opacity-90 transition"
          >
            Picked up — heading out
          </SubmitButton>
        </form>
      )}

      {order.status === "OUT_FOR_DELIVERY" && (
        <div className="flex flex-col gap-4">
          <PhotoActionForm
            action={markDeliveredAction.bind(null, order.id)}
            photoLabel="Photo proof of delivery"
            useCamera={false}
            submitLabel="Mark delivered"
          />
          <MarkFailedForm action={markFailedAction.bind(null, order.id)} />
        </div>
      )}

      {order.status === "DELIVERED" && (
        <div className="flex flex-col gap-3">
          {deliveryPhoto && <ZoomablePhoto src={deliveryPhoto.url} alt="Delivery photo you submitted" />}
          <p className="text-sm text-muted text-center">This order has been delivered.</p>
          <RetakePhotoForm
            action={retakeDeliveryPhotoAction.bind(null, order.id)}
            photoLabel="New delivery photo"
            triggerLabel="Photo didn't turn out well? Retake it"
            useCamera={false}
          />
        </div>
      )}

      {order.status === "FAILED_DELIVERY" && (
        <p className="text-sm text-muted text-center py-4">
          This delivery was marked as failed. Operations has been notified.
        </p>
      )}
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex gap-3 text-sm">
      <span className="w-20 shrink-0 text-muted">{label}</span>
      <span className="text-foreground">{value}</span>
    </div>
  );
}
