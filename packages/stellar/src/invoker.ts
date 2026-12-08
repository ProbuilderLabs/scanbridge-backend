/**
 * Sends contract calls signed by a service key (an agent wallet). Every call
 * is simulated first, so a call that would fail never costs a fee, and calls
 * from one key run one at a time so they never race on the sequence number.
 */
import {
  Account,
  BASE_FEE,
  Contract,
  contract,
  type Keypair,
  rpc,
  scValToNative,
  TransactionBuilder,
  type xdr,
} from "@stellar/stellar-sdk";

/** A contract call failed with one of the contract's own error codes. */
export class ContractCallError extends Error {
  override name = "ContractCallError";
  readonly code: number | null;
  readonly method: string;

  constructor(method: string, message: string, code: number | null) {
    super(`${method}: ${message}`);
    this.method = method;
    this.code = code;
  }
}

/** Pulls the contract error number out of a host error, e.g. `Error(Contract, #8)`. */
export function parseContractErrorCode(message: string): number | null {
  const match = /Error\(Contract, #(\d+)\)/.exec(message);
  return match ? Number(match[1]) : null;
}

export interface InvokeResult {
  hash: string;
  ledger: number;
  /** The call's return value, converted to native JavaScript. */
  returnValue: unknown;
}

export interface InvokerOptions {
  rpcUrl: string;
  networkPassphrase: string;
  signer: Keypair;
  /** Needed for the local quickstart network, which serves plain HTTP. */
  allowHttp?: boolean;
  /** How many times to poll for the result, one second apart. */
  pollAttempts?: number;
}

export function createInvoker(opts: InvokerOptions) {
  const server = new rpc.Server(opts.rpcUrl, { allowHttp: opts.allowHttp ?? false });
  const source = opts.signer.publicKey();
  let queue: Promise<unknown> = Promise.resolve();

  /** Runs `job` after every earlier job from this key has finished. */
  function serial<T>(job: () => Promise<T>): Promise<T> {
    const run = queue.then(job, job);
    queue = run.catch(() => undefined);
    return run;
  }

  async function build(contractId: string, method: string, args: xdr.ScVal[]) {
    const account = await server.getAccount(source);
    return new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: opts.networkPassphrase,
    })
      .addOperation(new Contract(contractId).call(method, ...args))
      .setTimeout(60)
      .build();
  }

  async function simulateTx(method: string, tx: Awaited<ReturnType<typeof build>>) {
    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      throw new ContractCallError(method, sim.error, parseContractErrorCode(sim.error));
    }
    return sim;
  }

  return {
    address: source,

    /** Read only call: simulates and returns the result without sending. */
    async read(contractId: string, method: string, args: xdr.ScVal[] = []): Promise<unknown> {
      const sim = await simulateTx(method, await build(contractId, method, args));
      return sim.result ? scValToNative(sim.result.retval) : null;
    },

    /** Simulates, signs, sends and waits for the result. */
    invoke(contractId: string, method: string, args: xdr.ScVal[] = []): Promise<InvokeResult> {
      return serial(async () => {
        const tx = await build(contractId, method, args);
        const sim = await simulateTx(method, tx);
        const prepared = rpc.assembleTransaction(tx, sim).build();
        prepared.sign(opts.signer);

        const sent = await server.sendTransaction(prepared);
        if (sent.status !== "PENDING" && sent.status !== "DUPLICATE") {
          throw new ContractCallError(method, `send failed with ${sent.status}`, null);
        }
        const final = await server.pollTransaction(sent.hash, {
          attempts: opts.pollAttempts ?? 30,
        });
        if (final.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
          throw new ContractCallError(method, `transaction ${final.status}`, null);
        }
        return {
          hash: sent.hash,
          ledger: final.ledger,
          returnValue: final.returnValue ? scValToNative(final.returnValue) : null,
        };
      });
    },
  };
}

export type Invoker = ReturnType<typeof createInvoker>;

export interface ReaderOptions {
  rpcUrl: string;
  networkPassphrase: string;
  allowHttp?: boolean;
}

/**
 * Read only calls with no key at all. Simulation does not check the source
 * account, so reads use the SDK's null account, like generated clients do.
 */
export function createReader(opts: ReaderOptions) {
  const server = new rpc.Server(opts.rpcUrl, { allowHttp: opts.allowHttp ?? false });
  return {
    async read(contractId: string, method: string, args: xdr.ScVal[] = []): Promise<unknown> {
      const tx = new TransactionBuilder(new Account(contract.NULL_ACCOUNT, "0"), {
        fee: BASE_FEE,
        networkPassphrase: opts.networkPassphrase,
      })
        .addOperation(new Contract(contractId).call(method, ...args))
        .setTimeout(60)
        .build();
      const sim = await server.simulateTransaction(tx);
      if (rpc.Api.isSimulationError(sim)) {
        throw new ContractCallError(method, sim.error, parseContractErrorCode(sim.error));
      }
      return sim.result ? scValToNative(sim.result.retval) : null;
    },
  };
}

export type Reader = ReturnType<typeof createReader>;
