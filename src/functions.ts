import type { REST } from "@discordjs/rest";
import {
  APIActionRowComponent,
  APIButtonComponent,
  APIContainerComponent,
  APIMessage,
  APIMessageTopLevelComponent,
  APISectionComponent,
  APITextDisplayComponent,
  ButtonStyle,
  ComponentType,
  MessageFlags,
} from "discord-api-types/v10";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import {
  Config,
  PreparedProductVariantRecord,
  ProductMap,
  ShopifyProduct,
  ShopifyResult,
  ProductVariantRecordsWithMessageId,
  ProductVariantWithIdMap,
  ProductVariantRecordWithMessageId,
} from "./model.js";
import * as z from "zod";
import { writeFileSync } from "node:fs";
import { logger } from "./logger.js";

export async function postOrEditItem(
  rest: REST,
  hookBase: string,
  components: APIMessageTopLevelComponent[],
  messageId?: string,
) {
  const body = {
    flags: MessageFlags.IsComponentsV2,
    allowed_mentions: { parse: [] },
    components,
  };
  try {
    if (messageId) {
      const url = `/${hookBase}/messages/${messageId}?with_components=true` as `/${string}`;
      return (await rest.patch(url, { body, auth: false })) as APIMessage;
    }
  } catch (_err) {
    const error = _err as Error;
    if (!("status" in error && error.status === 404)) {
      logger.error(error, "Non-404 error when trying to retrieve a webhook message");
      throw error;
    }
  }

  const url = `/${hookBase}?wait=true&with_components=true` as `/${string}`;
  return (await rest.post(url, { body, auth: false })) as APIMessage;
}

export async function postJournal(
  rest: REST,
  hookBase: string,
  journalThreadId: string,
  content: string,
) {
  const body = {
    content,
    allowed_mentions: { parse: [] },
  };

  await rest.post(`/${hookBase}?wait=true&thread_id=${journalThreadId}`, {
    auth: false,
    body,
  });
}

export async function loadConfig(path: string) {
  const configYaml = await readFile(path);
  const configObject = parse(configYaml.toString());

  return Config.parse(configObject);
}

const KEY_SEPARATOR = "|" as const;
export function recordKey(shopBase: string, productId: number, variantId: number) {
  return [shopBase, productId, variantId].join(KEY_SEPARATOR);
}

async function fetchProductPage(baseLink: string, pageSize: number, page: number) {
  const res = await fetch(`${baseLink}/products.json?limit=${pageSize}&page=${page}`).then((r) =>
    r.json(),
  );
  const products = ShopifyResult.parse(res).products;
  const productMap = new Map<number, z.output<typeof ShopifyProduct>>();

  for (const product of products) {
    productMap.set(product.id, product);
  }

  return productMap;
}

const MAX_PAGES = 50 as const;

export async function fetchProducts(baseLink: string, pageSize: number) {
  const productMap = new Map<number, z.output<typeof ShopifyProduct>>();

  for (let page = 1; page <= MAX_PAGES; page++) {
    const pageProducts = await fetchProductPage(baseLink, pageSize, page);
    const sizeBefore = productMap.size;
    pageProducts.forEach((product, key) => productMap.set(key, product));

    if (pageProducts.size < pageSize || productMap.size === sizeBefore) {
      return productMap;
    }
  }

  logger.warn(`Stopped fetching ${baseLink} after ${MAX_PAGES} pages`);
  return productMap;
}

export function filterRelevantVariants(
  products: ProductMap,
  webhookId: string,
  shopBase: string,
  {
    phrase_any: titleAny,
    vendor_any: vendorAny,
    allowed_sizes: allowedSizes,
  }: {
    phrase_any?: string[];
    vendor_any?: string[];
    allowed_sizes?: string[];
  },
) {
  const relevant = new Map<string, z.output<typeof PreparedProductVariantRecord>>();
  logger.debug({ titleAny, vendorAny }, `Filtering ${shopBase} for ${webhookId}`);
  const lowerAllowedSizes = allowedSizes?.map((size) => size.toLowerCase()) ?? [];

  for (const product of products.values()) {
    const productSizes = product.options?.find((option) => option.name.toLowerCase() === "size");

    const lowerTitle = product.title.toLowerCase();
    const lowerTags = product.tags?.map((tag) => tag.toLowerCase()) ?? [];
    const lowerVendor = product.vendor.toLowerCase();

    const phraseAnyConditionMet = titleAny?.some((phrase) => {
      const lowerPhrase = phrase.toLowerCase();
      return (
        lowerTitle.includes(lowerPhrase) ||
        lowerTags.some((tag) => tag.includes(lowerPhrase)) ||
        product.handle.split("-").some((handle) => handle.includes(lowerPhrase))
      );
    });

    const vendorAnyConditionMet = vendorAny?.some((phrase) =>
      lowerVendor.includes(phrase.toLowerCase()),
    );

    if (phraseAnyConditionMet || vendorAnyConditionMet) {
      for (const variant of product.variants) {
        if (productSizes) {
          const variantSize = [variant.option1, variant.option2, variant.option3].find(
            (option) => option && productSizes.values.includes(option),
          );

          if (variantSize) {
            const lowerSize = variantSize.toLowerCase();
            if (!lowerAllowedSizes?.includes(lowerSize)) {
              continue;
            }
          }
        }

        const key = recordKey(shopBase, product.id, variant.id);
        const name =
          variant.title === "Default Title" ? product.title : `${product.title} - ${variant.title}`;
        const image = variant.featured_image?.src ?? product.images?.[0]?.src;

        const variantCreatedAt = new Date(variant.created_at);
        const variantUpdatedAt = variant.updated_at ? new Date(variant.updated_at) : undefined;

        relevant.set(key, {
          key,
          price: Number(variant.price),
          available: variant.available,
          name,
          image,
          productId: product.id,
          variantId: variant.id,
          handle: product.handle,
          createdTimestamp: variantCreatedAt.getTime(),
          updatedTimestamp: variantUpdatedAt?.getTime(),
          hookId: webhookId,
          shopBase,
          vendor: product.vendor,
        });
      }
    }
  }

  return relevant;
}

export async function saveRecords(variants: ProductVariantWithIdMap, hookId: string) {
  const path = fileURLToPath(new URL(`../records/${hookId}.json`, import.meta.url));
  const stringVariants = JSON.stringify(
    Array.from(variants.values()).map((variant) => ({ ...variant, hookId })),
  );

  writeFileSync(path, stringVariants);
}

export async function loadRecords(hookId: string) {
  const map = new Map<string, z.output<typeof ProductVariantRecordWithMessageId>>();
  try {
    const res = await readFile(new URL(`../records/${hookId}.json`, import.meta.url));
    const records = ProductVariantRecordsWithMessageId.parse(JSON.parse(res.toString()));

    for (const record of records) {
      map.set(record.key, record);
    }

    return map;
  } catch (_error) {
    const error = _error as Error;
    logger.debug(error, `Error while trying to load records, assuming empty.`);
    return map;
  }
}

function formatDiscordTimestamp(ms: number) {
  return `<t:${Math.floor(ms / 1_000)}:F>`;
}

export function processVariantVersions(
  linkBaseUrl: string,
  productBefore?: z.output<typeof PreparedProductVariantRecord>,
  productAfter?: z.output<typeof PreparedProductVariantRecord>,
) {
  const newestVersion = productAfter ?? productBefore;
  if (!newestVersion) {
    throw new Error(
      `Expected to find either productBefore (${Boolean(productBefore)}) or productAfter (${Boolean(productAfter)}) but found none.`,
    );
  }

  const detailLines = [
    `Vendor: ${newestVersion.vendor}`,
    `Price: €${newestVersion.price}`,
    `Created: ${formatDiscordTimestamp(newestVersion.createdTimestamp)}`,
  ];

  if (newestVersion.updatedTimestamp) {
    detailLines.push(`Updated: ${formatDiscordTimestamp(newestVersion.updatedTimestamp)}`);
  }

  const display = newestVersion.image
    ? ({
        type: ComponentType.Section,
        components: [
          {
            type: ComponentType.TextDisplay,
            content: `### ${newestVersion.name}`,
          },
          {
            type: ComponentType.TextDisplay,
            content: detailLines.join("\n"),
          },
        ],
        accessory: {
          type: ComponentType.Thumbnail,
          media: {
            url: newestVersion.image,
          },
        },
      } satisfies APISectionComponent)
    : ({
        type: ComponentType.TextDisplay,
        content: [`### ${newestVersion.name}`, ...detailLines].join("\n"),
      } satisfies APITextDisplayComponent);

  return {
    newestVersion,
    productVariantLink: `[${newestVersion.name}](<${linkBaseUrl}/products/${newestVersion.handle}?variant=${newestVersion.variantId}>)`,
    component: [
      {
        type: ComponentType.Container,
        components: [
          display,
          {
            type: ComponentType.ActionRow,
            components: [
              {
                type: ComponentType.Button,
                style: ButtonStyle.Link,
                url: `${linkBaseUrl}/products/${newestVersion.handle}?variant=${newestVersion.variantId}`,
                label: "Shop",
              } satisfies APIButtonComponent,
            ],
          } satisfies APIActionRowComponent<APIButtonComponent>,
        ],
        accent_color: newestVersion.available ? 0x3ba55d : undefined,
      } satisfies APIContainerComponent,
    ],
    priceChange:
      productBefore && productAfter && productBefore.price !== productAfter.price
        ? {
            before: productBefore.price,
            after: productAfter.price,
          }
        : null,
    availableChange:
      productBefore && productAfter && productBefore.available !== productAfter.available
        ? {
            before: Boolean(productBefore.available),
            after: Boolean(productAfter.available),
          }
        : null,
  };
}
