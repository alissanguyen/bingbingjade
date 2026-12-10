import { Accordion } from "@/app/components/Accordion";

const fontClass = "bold text-emerald-600 dark:text-emerald-500";

const linkClass =
  "font-medium underline underline-offset-4 decoration-emerald-500/60 hover:text-emerald-700 dark:hover:text-emerald-400 transition-colors";


const faqs = [
  // ── About the jade ─────────────────────────────────────────────
  {
    id: "jade-type",
    question: "What jade do you sell?",
    answer: (
      <>
        Only <span className = {fontClass}>natural Type A jadeite</span> from Myanmar (Burma) and
        Guatemala. We never sell dyed, bleached, or polymer-filled jade, and
        any treatment is disclosed before purchase. Every piece is covered by
        our <span className = {fontClass}>lifetime authenticity guarantee</span>.
      </>
    ),
  },
  {
    id: "type-a-guarantee",
    question: "Do you guarantee your jade is Type A?",
    answer: (
      <>
        Yes, <span className = {fontClass}>for life</span>. If an independent lab ever finds a piece isn&apos;t
        as guaranteed, send us the report. Once verified (re-certification may
        be required), we&apos;ll issue a refund or other fair resolution.
      </>
    ),
  },
  {
    id: "certification",
    question: "Does my piece come with certification?",
    answer: (
      <>
        Pieces can be certified by trusted independent labs. <span className = {fontClass}>GIA</span> or{" "}
        <span className = {fontClass}>NGTC</span> certificates are available on request for an extra fee.
        Timing varies by item and lab.
      </>
    ),
  },
  {
    id: "natural-variation",
    question: "Why does my jade look different in person?",
    answer:
      "Lighting, cameras, and skin tone all change how jade looks. We share multiple photos and videos to help, but slight differences in color, glow, translucency, or natural features (cotton, stone lines, inclusions) are normal and not defects. Pink-toned lavender, for example, often looks brighter on camera.",
  },

  // ── Buying ─────────────────────────────────────────────────────
  {
    id: "how-to-buy",
    question: "How do I buy, and what payments do you accept?",
    answer: (
      <>
        Check out on our website with <span className = {fontClass}>Stripe</span>, or message us on
        WhatsApp, Instagram, or email via our{" "}
        <a href="/contact" target="_blank" rel="noopener noreferrer" className={linkClass}>
          Contact
        </a>{" "}
        page. We also accept Stripe invoices, Zelle, and wire transfer (when
        approved). Website payments may include a processing fee, and sales tax
        applies based on your delivery address where required.
      </>
    ),
  },
  {
    id: "custom-sourcing",
    question: "Can you find a specific piece for me?",
    answer: (
      <>
        Yes. Tell us your style, size, budget, and quality goals, and we&apos;ll
        search our supplier network for a match. Requests are selective, so the
        more detail the better:{" "}
        <a href="/custom-sourcing" target="_blank" rel="noopener noreferrer" className={linkClass}>
          Custom Sourcing Request
        </a>
        .
      </>
    ),
  },
  {
    id: "high-value-orders",
    question: "Do high-value orders have special requirements?",
    answer:
      "They may need identity verification, wire transfer, insured shipping, or signature confirmation. We may decline a transaction when needed to protect both you and us.",
  },

  // ── Shipping ───────────────────────────────────────────────────
  {
    id: "inventory-types",
    question: `What's the difference between "Ship Now" and "Sourced for You"?`,
    answer:
      "“Ship Now” pieces are in our U.S. inventory and ship in 2–5 business days. “Sourced for You” pieces are special-order pieces from our sourcing network, offering a wider selection, and arrive in about 2–4 weeks.",
  },
  {
    id: "standard-shipping",
    question: "How does shipping work?",
    answer:
      "U.S. shipping is free on all orders. Delivery time depends on the order type (see above) and can shift due to sourcing, certification, customs, or carrier delays.",
  },
  {
    id: "expedited-sourcing",
    question: "Can I get a Sourced for You piece faster?",
    answer:
      "Yes. Priority Sourcing is $100 (+$10 per additional item) and moves your order to the front of the line. Great for gifts and deadlines.",
  },
  {
    id: "shipping-insurance",
    question: "Do you offer shipping insurance?",
    answer:
      "Yes, for an added fee, requested before shipment. We strongly recommend it, with signature confirmation, for high-value pieces. Without insurance, our options are limited if a package is lost, stolen, or damaged in transit.",
  },

  // ── Returns & claims ───────────────────────────────────────────
  {
    id: "returns-exchanges",
    question: "Can I return or exchange an item?",
    answer: (
      <>
        <span className = {fontClass}>Ship Now</span> pieces can be returned or exchanged if notified to us within 48 hours
        of delivery in unworn, unaltered, and original condition. Restocking,
        shipping, and payment processing fees may apply.
        <br />
        <br />
        <span className = {fontClass}>Final sale</span> (no change-of-mind returns, exchanges, or
        cancellations): Sourced for You, custom, resized, altered, specially
        requested, and clearance pieces.
      </>
    ),
  },
  {
    id: "damaged-claims",
    question: "What if my item arrives damaged or not as shown?",
    answer:
      "Contact us within 24 hours of delivery with photos of the item, packaging, and shipping label. This applies to all orders, including final sale. An unboxing video is strongly recommended. We review every case carefully.",
  },
  {
    id: "care-warranty",
    question: "What does your guarantee cover?",
    answer:
      "Authenticity and accurate description, for life. Every piece is inspected and documented before shipping. Damage after delivery isn't covered, including drops, impact, wear, resizing, alteration, or third-party repair. Claims are reviewed using our order records, pre-shipment documentation, and your evidence.",
  },
  {
    id: "refund-timeline",
    question: "How do refunds work?",
    answer:
      "Refunds are issued once the returned item is received, inspected, and approved. Some may need re-certification to confirm it's the same piece in the same condition. Shipping, return shipping, insurance, payment processing, certification, and expedited or priority fees are generally non-refundable unless part of an approved claim or required by law.",
  },
  {
    id: "jewelry-care-services",
    question: "Do you offer restringing, polishing, or repair?",
    answer:
      "Yes. Restringing is free (no labor charge) for eligible BingBing Jade bead bracelets; return shipping may apply. Polishing, resizing, and repair are available for a fee, depending on the piece and damage. Send us photos for an evaluation before shipping anything.",
  },
];;

export default function FAQ() {
  return (
    <div className="mx-auto max-w-3xl px-6 py-16">
      <h1 className="text-2xl sm:text-3xl font-bold text-gray-900 dark:text-gray-100">Frequently Asked Questions</h1>
      <p className="mt-2 text-gray-500 dark:text-gray-400 text-md">Everything you need to know about BingBing Jadeite.</p>
      <div className="mt-10">
        <Accordion items={faqs.map((f) => ({ id: f.id, heading: f.question, content: f.answer }))} />
      </div>
    </div>
  );
}
