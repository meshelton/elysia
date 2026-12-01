import { eventStoreContract } from "../src/testing/eventStoreContract.ts";
import { EventStoreMemory } from "../src/testing/EventStoreMemory.ts";

eventStoreContract("in memory", EventStoreMemory);
