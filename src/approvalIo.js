import { readContract, writeContract, waitForTransactionReceipt } from "wagmi/actions";
import { config } from "./wagmi.js";

export const wagmiIo = {
  read: (args) => readContract(config, args),
  write: (args) => writeContract(config, args),
  wait: (args) => waitForTransactionReceipt(config, args),
};
