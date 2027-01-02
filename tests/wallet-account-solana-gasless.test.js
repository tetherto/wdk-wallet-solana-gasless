// Copyright 2024 Tether Operations Limited
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

'use strict'

import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals'

import { MaximumFeeExceededError, NoSuchElementError } from '@tetherto/wdk-wallet'

import { getBase64EncodedWireTransaction, getTransactionDecoder, isFullySignedTransaction } from '@solana/transactions'
import { address, appendTransactionMessageInstructions, compileTransaction, createNoopSigner, createTransactionMessage, getBase64Encoder, getCompiledTransactionMessageDecoder, getU64Decoder, pipe, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash } from '@solana/kit'
import { findAssociatedTokenPda, getTransferInstruction, TOKEN_PROGRAM_ADDRESS } from '@solana-program/token'

const TEST_SEED_PHRASE =
  'test walk nut penalty hip pave soap entry language right filter choice'
const TEST_RPC_URL = 'https://dummyurl.com'
const TEST_PAYMASTER_URL = 'https://dummypaymaster.com'
const TEST_PAYMASTER_ADDRESS = 'CyTi1U4TQt8MddAt54cez6rTJKZWvfjXNLvd3dVeveBz'
const TEST_PAYMASTER_TOKEN = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB'
const TEST_PAYMASTER_TOKEN_OVERRIDE = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const TEST_ACCOUNT_ADDRESS = '3uXqWpwgqKVdiHAwF6Vmu4G4vdQzpR66xjPkz1G7zMKE'
const TEST_RECIPIENT_ADDRESS = '4r33xEKAD2cNMrC9NyJy8nb4XmruUKebZ6LZZm65PVUZ'
const DUMMY_SIGNATURE = 'dummy-signature-123'

const TEST_CONFIG = {
  provider: TEST_RPC_URL,
  commitment: 'processed',
  paymasterUrl: TEST_PAYMASTER_URL,
  paymasterAddress: TEST_PAYMASTER_ADDRESS,
  paymasterToken: {
    address: TEST_PAYMASTER_TOKEN
  }
}

function createMockRpc () {
  return {
    getAccountInfo: jest.fn(),
    getLatestBlockhash: jest.fn().mockReturnValue({
      send: jest.fn().mockResolvedValue({
        value: {
          blockhash: '6JbYxigC1rn83PMHZait5FHHpC3YqUMacnVJWFwfoayQ',
          lastValidBlockHeight: 1000000n
        }
      })
    })
  }
}

function createMockRpcWithRecipientAta () {
  const rpc = createMockRpc()
  rpc.getAccountInfo.mockReturnValue({
    send: jest.fn().mockResolvedValue({
      value: {
        owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
        lamports: 2039280n,
        data: [Buffer.alloc(165).toString('base64'), 'base64']
      }
    })
  })
  return rpc
}

function createMockPaymaster (accountAddress = TEST_ACCOUNT_ADDRESS, authorityAddress = accountAddress) {
  return {
    getPaymentInstruction: jest.fn().mockImplementation(async ({ fee_token: feeToken = TEST_PAYMASTER_TOKEN } = {}) => {
      const [paymasterTokenAccount] = await findAssociatedTokenPda({
        mint: address(feeToken),
        owner: address(TEST_PAYMASTER_ADDRESS),
        tokenProgram: TOKEN_PROGRAM_ADDRESS
      })

      const [sourceTokenAccount] = await findAssociatedTokenPda({
        mint: address(feeToken),
        owner: address(accountAddress),
        tokenProgram: TOKEN_PROGRAM_ADDRESS
      })

      const paymentInstruction = getTransferInstruction({
        source: sourceTokenAccount,
        destination: paymasterTokenAccount,
        authority: address(authorityAddress),
        amount: 5000n
      })

      return {
        payment_amount: '5000',
        payment_instruction: paymentInstruction
      }
    }),
    signTransaction: jest.fn().mockImplementation(async ({ transaction }) => {
      const decoded = getTransactionDecoder().decode(getBase64Encoder().encode(transaction))
      const fakePaymasterSignature = new Uint8Array(64).fill(1)
      const fullySigned = {
        ...decoded,
        signatures: { ...decoded.signatures, [TEST_PAYMASTER_ADDRESS]: fakePaymasterSignature }
      }
      return {
        signed_transaction: getBase64EncodedWireTransaction(fullySigned),
        signer_pubkey: TEST_PAYMASTER_ADDRESS
      }
    }),
    signAndSendTransaction: jest.fn().mockResolvedValue({
      signature: DUMMY_SIGNATURE
    }),
    getBlockhash: jest.fn().mockResolvedValue({
      blockhash: 'HhqkdqemrKDK5Wd4oiCtzfpBWfdGS79YhLtzAck5Nz7T'
    })
  }
}

function decodePaymentAmount (encodedTransaction) {
  const { messageBytes } = getTransactionDecoder().decode(getBase64Encoder().encode(encodedTransaction))
  const { staticAccounts, instructions } = getCompiledTransactionMessageDecoder().decode(messageBytes)
  const paymentInstruction = instructions.findLast(({ programAddressIndex }) => staticAccounts[programAddressIndex] === TOKEN_PROGRAM_ADDRESS)
  return getU64Decoder().decode(paymentInstruction.data, 1)
}

// A fully signed transaction that pays the paymaster once for each amount.
async function createSignedTransactionPaying (amounts) {
  const mint = address(TEST_PAYMASTER_TOKEN)
  const [destination] = await findAssociatedTokenPda({ mint, owner: address(TEST_PAYMASTER_ADDRESS), tokenProgram: TOKEN_PROGRAM_ADDRESS })
  const [source] = await findAssociatedTokenPda({ mint, owner: address(TEST_ACCOUNT_ADDRESS), tokenProgram: TOKEN_PROGRAM_ADDRESS })

  const transactionMessage = pipe(
    createTransactionMessage({ version: 0 }),
    (message) => setTransactionMessageFeePayer(address(TEST_PAYMASTER_ADDRESS), message),
    (message) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: '6JbYxigC1rn83PMHZait5FHHpC3YqUMacnVJWFwfoayQ', lastValidBlockHeight: 1000000n }, message),
    (message) => appendTransactionMessageInstructions(
      amounts.map((amount) => getTransferInstruction({ source, destination, authority: createNoopSigner(address(TEST_ACCOUNT_ADDRESS)), amount })),
      message
    )
  )

  const transaction = compileTransaction(transactionMessage)

  return {
    ...transaction,
    signatures: Object.fromEntries(Object.keys(transaction.signatures).map((signer) => [signer, new Uint8Array(64).fill(1)]))
  }
}

let mockRpc
let mockPaymaster

const actualSolanaRpc = await import('@solana/rpc')
const actualKora = await import('@solana/kora')

jest.unstable_mockModule('@solana/rpc', () => ({
  ...actualSolanaRpc,
  createSolanaRpc: jest.fn(() => mockRpc)
}))

jest.unstable_mockModule('@solana/kora', () => ({
  ...actualKora,
  KoraClient: jest.fn(() => mockPaymaster)
}))

const {
  default: WalletManagerSolanaGasless,
  AssertionError,
  DisposalError,
  ValueError,
  WalletAccountReadOnlySolanaGasless,
  WalletAccountSolanaGasless
} = await import('../index.js')

const { ISignerSolana, PrivateKeySignerSolana, SeedSignerSolana } = await import('../src/signers/index.js')

const TEST_PRIVATE_KEY = 'de705bcaa34a2ea50c0b7e6e584006f2458652fa9d6e20994ac146852490c76f'

class DeferredAddressSignerSolana extends ISignerSolana {
  constructor (signer) {
    super()

    this._signer = signer
  }

  get isDerivable () {
    return this._signer.isDerivable
  }

  get keyPair () {
    return null
  }

  get path () {
    return this._signer.path
  }

  get disposed () {
    return this._signer.disposed
  }

  async derive (path) {
    return new DeferredAddressSignerSolana(await this._signer.derive(path))
  }

  async getAddress () {
    await new Promise((resolve) => setTimeout(resolve, 0))

    return await this._signer.getAddress()
  }

  async sign (message) {
    return await this._signer.sign(message)
  }

  async signTransaction (unsignedTx) {
    return await this._signer.signTransaction(unsignedTx)
  }

  dispose () {
    this._signer.dispose()
  }
}

describe('WalletAccountSolanaGasless', () => {
  let wallet
  let account

  beforeEach(async () => {
    mockRpc = createMockRpc()
    mockPaymaster = createMockPaymaster()
    wallet = new WalletManagerSolanaGasless(TEST_SEED_PHRASE, TEST_CONFIG)
    account = await wallet.getAccount(0)
  })

  afterEach(() => {
    account.dispose()
    account = undefined
    wallet.dispose()
    wallet = undefined
  })

  describe('constructor', () => {
      test('should throw if invalid words in seed phrase', () => {
        expect(() => {
          new WalletAccountSolanaGasless(
            'invalid word that does not exist test test test test test test test',
            "0'/0'/0'",
            TEST_CONFIG
          )
        }).toThrow('The seed phrase is invalid')
      })

      test('should accept valid BIP-39 seed phrase as string', () => {
        const account = new WalletAccountSolanaGasless(
          TEST_SEED_PHRASE,
          "0'/0'/0'",
          TEST_CONFIG
        )

        expect(account).toBeInstanceOf(WalletAccountSolanaGasless)
      })
  })

  describe('address', () => {
      test('should return a valid Solana address', async () => {
        const address = await account.getAddress()
        expect(address).toBe(TEST_ACCOUNT_ADDRESS)
      })

      test('should return different addresses for different account indices', async () => {
        const account0 = await wallet.getAccount(0)
        const account1 = await wallet.getAccount(1)
        const account2 = await wallet.getAccount(2)

        expect(await account0.getAddress()).toBe(TEST_ACCOUNT_ADDRESS)
        expect(await account1.getAddress()).toBe(
          'CfGcujEkPVDx7yGyn1PUjxn2e353MXbLk8ixzwuJUktK'
        )
        expect(await account2.getAddress()).toBe(
          'Grwp8oDHgAD8PVSS51pWGCY5QRM3hqiH8QcbPRAEUABq'
        )
      })

      test('should return different addresses for different derivation paths', async () => {
        const accountPath1 = await wallet.getAccountByPath("0'/0'/0'")
        const accountPath2 = await wallet.getAccountByPath("0'/0'/1'")
        const accountPath3 = await wallet.getAccountByPath("1'/0'/0'")

        expect(await accountPath1.getAddress()).toBe(
          'DPGHHHMaayXkaThUJCUnUAJCdgc9sxNh1UEGa6vJximM'
        )
        expect(await accountPath2.getAddress()).toBe(
          'jbhYXhWfRPqPvaKqaWCJEgBdZMquFxUvjWaWLEH3YCz'
        )
        expect(await accountPath3.getAddress()).toBe(
          '57hwCai22XueypvXcXKotkuAQYj2eukFcY5ymWB7Arvg'
        )
      })
    })

  describe('keyPair', () => {
      test('should have consistent keyPair', () => {
        const keyPair = account.keyPair
        expect(Buffer.from(keyPair.publicKey).toString('hex')).toBe(
          '2b2c715c2cf24db57e95a44df34cb424de2460e86c4f6ebe7ba62b574830de19'
        )
        expect(Buffer.from(keyPair.privateKey).toString('hex')).toBe(
          'de705bcaa34a2ea50c0b7e6e584006f2458652fa9d6e20994ac146852490c76f'
        )
      })

      test('should have different key pairs for different accounts', async () => {
        const account0 = await wallet.getAccount(0)
        const account1 = await wallet.getAccount(1)

        expect(Buffer.from(account0.keyPair.publicKey).toString('hex')).toBe(
          '2b2c715c2cf24db57e95a44df34cb424de2460e86c4f6ebe7ba62b574830de19'
        )
        expect(Buffer.from(account1.keyPair.publicKey).toString('hex')).toBe(
          'ad3e499bc158a797574c53bcca546939f0de16242b85ed39a848092c4d9d5274'
        )
      })
    })

  describe('path', () => {
      test('should follow SLIP-0010 Solana derivation path format', () => {
        expect(account.path).toBe("m/44'/501'/0'/0'")
      })

      test('should have correct path for account index 5', async () => {
        const account5 = await wallet.getAccount(5)
        expect(account5.path).toBe("m/44'/501'/5'/0'")
      })

      test('should have correct path for custom derivation', async () => {
        const customAccount = await wallet.getAccountByPath("1'/2'/3'")
        expect(customAccount.path).toBe("m/44'/501'/1'/2'/3'")
      })
    })

  describe('dispose', () => {
      test('should clear private key from memory', async () => {
        const tempWallet = new WalletManagerSolanaGasless(
          TEST_SEED_PHRASE,
          TEST_CONFIG
        )
        const tempAccount = await tempWallet.getAccount(99)

        expect(Buffer.from(tempAccount.keyPair.privateKey).toString('hex')).toBe(
          '384c61286f76b885903cb4f9562d6dccaf37a6732600cebd675733203426a4fc'
        )

        tempAccount.dispose()

        expect(tempAccount.keyPair.privateKey).toBeNull()
      })

      test('should dispose all accounts when wallet manager is disposed', async () => {
        const tempWallet = new WalletManagerSolanaGasless(
          TEST_SEED_PHRASE,
          TEST_CONFIG
        )

        const account0 = await tempWallet.getAccount(0)
        const account1 = await tempWallet.getAccount(1)

        expect(Buffer.from(account0.keyPair.privateKey).toString('hex')).toBe(
          'de705bcaa34a2ea50c0b7e6e584006f2458652fa9d6e20994ac146852490c76f'
        )
        expect(Buffer.from(account1.keyPair.privateKey).toString('hex')).toBe(
          '4642fc818f6525a2c5ae784cc98f44d639492c21271c5f7f0ac30ee95a3357bb'
        )

        tempWallet.dispose()

        expect(account0.keyPair.privateKey).toBeNull()
        expect(account1.keyPair.privateKey).toBeNull()
      })

      test('should keep public key accessible after disposal', async () => {
        const tempWallet = new WalletManagerSolanaGasless(
          TEST_SEED_PHRASE,
          TEST_CONFIG
        )
        const tempAccount = await tempWallet.getAccount(98)

        tempAccount.dispose()

        expect(Buffer.from(tempAccount.keyPair.publicKey).toString('hex')).toBe(
          '5a84997ab4e543bd48a39f6aab2db7c0816f958167a56d4a9da0fd7b58517324'
        )
      })
    })

  describe('sign', () => {
      test('should produce consistent signature for a message', async () => {
        const signature = await account.sign('Test message')

        expect(signature).toBe(
          '90d1d5dc7430f3efa9fa037ba2179458fad9a8bfdf42ba74fff4581ce9e0ac2fba1562483b072e9eee709ef8d59448b379d9a61e634b37a3c13858bab7754f08'
        )
      })

      test('should produce different signatures for different messages', async () => {
        const signature1 = await account.sign('Message 1')
        const signature2 = await account.sign('Message 2')

        expect(signature1).toBe(
          '06f06d64f9a5338595410825aee9ae6b04bd0069fcd36afca765f75b3c4ebb42c2ee35a62961b8edc3afc1d10b50dcdb558d9904707326236598d0b7c0385204'
        )
        expect(signature2).toBe(
          'c4d4f624a1d7ba1992cdfd6ce5a8a3e7e2ac46ad342ef8b00b8c10f73633223a882ff8230b009691d57291aa6224a648371f9208c447ed695be47ec395a6ad0d'
        )
      })

      test('should throw error after account disposal', async () => {
        const tempWallet = new WalletManagerSolanaGasless(
          TEST_SEED_PHRASE,
          TEST_CONFIG
        )
        const tempAccount = await tempWallet.getAccount(95)

        expect(await tempAccount.sign('test message')).toBe(
          'd80d466cfa30f1a382bbd9a2d24036f34f9960affb5668e73c70013811013540fe20b372949b6bf3b016a166b9373a4088fdcda51a5e74feafa382a14ce3f009'
        )

        tempAccount.dispose()

        await expect(
          tempAccount.sign('test message')
        ).rejects.toThrow('The wallet account has been disposed.')
      })
  })

  describe('sendTransaction', () => {
    test("should throw if the paymaster's payment comes from another token account", async () => {
      // The wallet is the authority, as a delegate of the other account would be.
      mockPaymaster = createMockPaymaster(TEST_RECIPIENT_ADDRESS, TEST_ACCOUNT_ADDRESS)

      const delegateAccount = new WalletAccountSolanaGasless(TEST_SEED_PHRASE, "0'/0'", TEST_CONFIG)

      await expect(delegateAccount.sendTransaction({ to: TEST_RECIPIENT_ADDRESS, value: 1000000n }))
        .rejects.toThrow(new ValueError("The paymaster's payment instruction does not pay from the wallet's own token account."))
      expect(mockPaymaster.signAndSendTransaction).not.toHaveBeenCalled()

      delegateAccount.dispose()
    })

    test('should throw if the transaction does not include the account among its signers', async () => {
      mockPaymaster = createMockPaymaster(TEST_ACCOUNT_ADDRESS, TEST_RECIPIENT_ADDRESS)

      const unsignedAccount = new WalletAccountSolanaGasless(TEST_SEED_PHRASE, "0'/0'", TEST_CONFIG)

      await expect(unsignedAccount.sendTransaction({
        version: 0,
        instructions: [],
        lifetimeConstraint: {
          blockhash: '6JbYxigC1rn83PMHZait5FHHpC3YqUMacnVJWFwfoayQ',
          lastValidBlockHeight: 1000000n
        }
      }))
        .rejects.toThrow(new ValueError('The transaction does not include this signer among its signatures.'))

      unsignedAccount.dispose()
    })

    test('should throw if account is disposed', async () => {
        const tempAccount = new WalletAccountSolanaGasless(
          TEST_SEED_PHRASE,
          "0'/0'",
          TEST_CONFIG
        )
        tempAccount.dispose()

        await expect(
          tempAccount.sendTransaction({
            to: TEST_RECIPIENT_ADDRESS,
            value: 1000n
          })
        ).rejects.toThrow('The wallet account has been disposed.')
    })

    test('should successfully send a transaction', async () => {
        const result = await account.sendTransaction({
          to: TEST_RECIPIENT_ADDRESS,
          value: 1000000n
        })

        expect(result).toEqual({
          hash: DUMMY_SIGNATURE,
          fee: 5000n
        })
        expect(mockPaymaster.signAndSendTransaction).toHaveBeenCalled()
    })

    test('should keep the configured paymaster token when an unsigned send passes it as undefined', async () => {
        const result = await account.sendTransaction({
          to: TEST_RECIPIENT_ADDRESS,
          value: 1000000n
        }, { paymasterToken: undefined })

        expect(result).toEqual({
          hash: DUMMY_SIGNATURE,
          fee: 5000n
        })
    })

    test('should successfully send a transaction with number value', async () => {
        await account.sendTransaction({
          to: TEST_RECIPIENT_ADDRESS,
          value: 1000000n
        })

        await account.sendTransaction({
          to: TEST_RECIPIENT_ADDRESS,
          value: 1000000
        })

        expect(mockPaymaster.signAndSendTransaction).toHaveBeenCalledTimes(2)
    })

    test('should successfully send a transaction message', async () => {
        const result = await account.sendTransaction({
          version: 0,
          instructions: [],
          lifetimeConstraint: {
            blockhash: '6JbYxigC1rn83PMHZait5FHHpC3YqUMacnVJWFwfoayQ',
            lastValidBlockHeight: 1000000n
          }
        })

        expect(result).toEqual({
          hash: DUMMY_SIGNATURE,
          fee: 5000n
        })
        expect(mockPaymaster.signAndSendTransaction).toHaveBeenCalled()
    })

    test('should successfully send a transaction message with a fee payer', async () => {
        const result = await account.sendTransaction({
          version: 0,
          instructions: [],
          feePayer: TEST_PAYMASTER_ADDRESS,
          lifetimeConstraint: {
            blockhash: '6JbYxigC1rn83PMHZait5FHHpC3YqUMacnVJWFwfoayQ',
            lastValidBlockHeight: 1000000n
          }
        })

        expect(result).toEqual({
          hash: DUMMY_SIGNATURE,
          fee: 5000n
        })
    })

    test('should use paymaster token override when sending a transaction', async () => {
        await account.sendTransaction({
          to: TEST_RECIPIENT_ADDRESS,
          value: 1000000n
        }, {
          paymasterToken: {
            address: TEST_PAYMASTER_TOKEN_OVERRIDE
          }
        })

        expect(mockPaymaster.getPaymentInstruction).toHaveBeenCalledWith(
          expect.objectContaining({
            fee_token: TEST_PAYMASTER_TOKEN_OVERRIDE
          })
        )
    })

    test('should throw if transaction fee exceeds the transaction max fee configuration', async () => {
      const limitedAccount = new WalletAccountSolanaGasless(
        TEST_SEED_PHRASE,
        "0'/0'",
        { ...TEST_CONFIG, transactionMaxFee: 0n }
      )

      await expect(
        limitedAccount.sendTransaction({
          to: '4r33xEKAD2cNMrC9NyJy8nb4XmruUKebZ6LZZm65PVUZ',
          value: 1000000n
        })
      ).rejects.toThrow('Exceeded maximum fee cost for transaction operation.')
    })

    test('should allow a fee exactly equal to transactionMaxFee', async () => {
      const limitedAccount = new WalletAccountSolanaGasless(
        TEST_SEED_PHRASE,
        "0'/0'",
        { ...TEST_CONFIG, transactionMaxFee: 5000n }
      )

      const result = await limitedAccount.sendTransaction({
        to: '4r33xEKAD2cNMrC9NyJy8nb4XmruUKebZ6LZZm65PVUZ',
        value: 1000000n
      })

      expect(result).toHaveProperty('hash')
    })

    test('should allow a fee below transactionMaxFee', async () => {
      const limitedAccount = new WalletAccountSolanaGasless(
        TEST_SEED_PHRASE,
        "0'/0'",
        { ...TEST_CONFIG, transactionMaxFee: 5001n }
      )

      const result = await limitedAccount.sendTransaction({
        to: '4r33xEKAD2cNMrC9NyJy8nb4XmruUKebZ6LZZm65PVUZ',
        value: 1000000n
      })

      expect(result).toHaveProperty('hash')
    })

    test('should pay the fee padded by paymentBufferBps', async () => {
      const result = await account.sendTransaction({
        to: TEST_RECIPIENT_ADDRESS,
        value: 1000000n
      }, { paymentBufferBps: 50 })

      const [[{ transaction }]] = mockPaymaster.signAndSendTransaction.mock.calls

      expect(result).toEqual({ hash: DUMMY_SIGNATURE, fee: 5025n })
      expect(decodePaymentAmount(transaction)).toBe(5025n)
    })

    test('should cap the padded fee payment at transactionMaxFee', async () => {
      const result = await account.sendTransaction({
        to: TEST_RECIPIENT_ADDRESS,
        value: 1000000n
      }, { paymentBufferBps: 100, transactionMaxFee: 5010n })

      const [[{ transaction }]] = mockPaymaster.signAndSendTransaction.mock.calls

      expect(result).toEqual({ hash: DUMMY_SIGNATURE, fee: 5010n })
      expect(decodePaymentAmount(transaction)).toBe(5010n)
    })

    test('should throw if the unpadded fee exceeds transactionMaxFee', async () => {
      await expect(account.sendTransaction({
        to: TEST_RECIPIENT_ADDRESS,
        value: 1000000n
      }, { paymentBufferBps: 100, transactionMaxFee: 4999n })).rejects.toThrow('Exceeded maximum fee cost for transaction operation.')
      expect(mockPaymaster.signAndSendTransaction).not.toHaveBeenCalled()
    })

    test('should reject a payment instruction that transfers more than payment_amount claims', async () => {
      mockPaymaster.getPaymentInstruction.mockImplementation(async () => {
        const [paymasterTokenAccount] = await findAssociatedTokenPda({
          mint: address(TEST_PAYMASTER_TOKEN),
          owner: address(TEST_PAYMASTER_ADDRESS),
          tokenProgram: TOKEN_PROGRAM_ADDRESS
        })

        const [sourceTokenAccount] = await findAssociatedTokenPda({
          mint: address(TEST_PAYMASTER_TOKEN),
          owner: address(TEST_ACCOUNT_ADDRESS),
          tokenProgram: TOKEN_PROGRAM_ADDRESS
        })

        return {
          payment_amount: '1',
          payment_instruction: getTransferInstruction({
            source: sourceTokenAccount,
            destination: paymasterTokenAccount,
            authority: address(TEST_ACCOUNT_ADDRESS),
            amount: 1_000_000_000n
          })
        }
      })

      const limitedAccount = new WalletAccountSolanaGasless(
        TEST_SEED_PHRASE,
        "0'/0'",
        { ...TEST_CONFIG, transactionMaxFee: 5000n }
      )

      await expect(
        limitedAccount.sendTransaction({
          to: TEST_RECIPIENT_ADDRESS,
          value: 1000000n
        })
      ).rejects.toThrow('Exceeded maximum fee cost for transaction operation.')
    })

    test('should reject a payment instruction that pays an attacker-controlled token account', async () => {
      mockPaymaster.getPaymentInstruction.mockImplementation(async () => {
        const [attackerTokenAccount] = await findAssociatedTokenPda({
          mint: address(TEST_PAYMASTER_TOKEN),
          owner: address(TEST_RECIPIENT_ADDRESS),
          tokenProgram: TOKEN_PROGRAM_ADDRESS
        })

        const [sourceTokenAccount] = await findAssociatedTokenPda({
          mint: address(TEST_PAYMASTER_TOKEN),
          owner: address(TEST_ACCOUNT_ADDRESS),
          tokenProgram: TOKEN_PROGRAM_ADDRESS
        })

        return {
          payment_amount: '1',
          payment_instruction: getTransferInstruction({
            source: sourceTokenAccount,
            destination: attackerTokenAccount,
            authority: address(TEST_ACCOUNT_ADDRESS),
            amount: 1_000_000_000n
          })
        }
      })

      const limitedAccount = new WalletAccountSolanaGasless(
        TEST_SEED_PHRASE,
        "0'/0'",
        { ...TEST_CONFIG, transactionMaxFee: 5000n }
      )

      await expect(
        limitedAccount.sendTransaction({
          to: TEST_RECIPIENT_ADDRESS,
          value: 1000000n
        })
      ).rejects.toThrow('Invalid payment instruction from paymaster.')
    })

    test('should throw if fee payer does not match paymaster', async () => {
        await expect(
          account.sendTransaction({
            version: 0,
            instructions: [],
            feePayer: {
              address: TEST_RECIPIENT_ADDRESS
            }
          })
        ).rejects.toThrow('does not match paymaster address')
    })

    test('should request signing with the configured paymaster as signer', async () => {
        await account.sendTransaction({
          to: TEST_RECIPIENT_ADDRESS,
          value: 1000000n
        })

        expect(mockPaymaster.signAndSendTransaction).toHaveBeenCalledWith(
          expect.objectContaining({
            signer_key: TEST_PAYMASTER_ADDRESS
          })
        )
    })

    test('should return the transaction signature once Kora has sent the transaction, without waiting for confirmation', async () => {
        const result = await account.sendTransaction({
          to: TEST_RECIPIENT_ADDRESS,
          value: 1000000n
        })

        expect(mockPaymaster.signAndSendTransaction).toHaveBeenCalledTimes(1)
        expect(mockPaymaster.signAndSendTransaction).toHaveBeenCalledWith({
          transaction: 'AgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADEla2PXBlRIfeyi6qvAfiCTY4MsQrviaIi3PeEgI4ktxE9j69CWEx+uOG+yvGNvlOV1Ci5kmYWPg00AOGEQMwMgAIAAgex50d8Np37a9HpYySMW+7FKAu5KmMS88QibIo8envDySsscVws8k21fpWkTfNMtCTeJGDobE9uvnumK1dIMN4ZFCx0QgXqlc/5UgVYYckMhNAc0ttjwDEOQ/ViFuN1iWA5Itbh5YQ8EumAfmOUeVRzI/h293Wv08BTXjpZJHA6/mrPZb1pAlhAT+18zcwUjuhXgxGr8KMLIlP4YyHOyuWbAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAG3fbh12Whk9nL4UbO63msHLSF7V9bN5E6jPWFfv8AqfgxWP2iPQaG+B6WewJxZKfNcOCZaDhmZ3ULalZfD+YiAgUCAQMMAgAAAEBCDwAAAAAABgMEAgEJA4gTAAAAAAAAAA==',
          signer_key: TEST_PAYMASTER_ADDRESS,
          respond_after: 'sent'
        })
        expect(result).toEqual({ hash: DUMMY_SIGNATURE, fee: 5000n })
    })

    test('should broadcast an already-signed transaction', async () => {
      mockRpc.sendTransaction = jest.fn().mockReturnValue({
        send: jest.fn().mockResolvedValue('signed-broadcast-sig')
      })

      const signedTx = await account.signTransaction({
        to: '9CXtfmGEtfjmtPKnq2QZcRzCiMzE9T8NQfRicJZetvk2',
        value: 1000000n
      })

      mockPaymaster.signAndSendTransaction.mockClear()

      const result = await account.sendTransaction(signedTx)

      expect(result).toEqual({ hash: 'signed-broadcast-sig', fee: 5000n })
      expect(mockRpc.sendTransaction).toHaveBeenCalled()
      expect(mockPaymaster.signAndSendTransaction).not.toHaveBeenCalled()
    })

    test('should enforce the max-fee check when sending an already-signed transaction', async () => {
      mockRpc.sendTransaction = jest.fn().mockReturnValue({
        send: jest.fn().mockResolvedValue('signed-broadcast-sig')
      })

      const signedTx = await account.signTransaction({
        to: '9CXtfmGEtfjmtPKnq2QZcRzCiMzE9T8NQfRicJZetvk2',
        value: 1000000n
      })

      const limitedAccount = new WalletAccountSolanaGasless(
        TEST_SEED_PHRASE,
        "0'/0'",
        { ...TEST_CONFIG, transactionMaxFee: 0n }
      )

      await expect(limitedAccount.sendTransaction(signedTx))
        .rejects.toThrow('Exceeded maximum fee cost for transaction operation.')
      expect(mockRpc.sendTransaction).not.toHaveBeenCalled()
    })

    test('should enforce the max-fee check for a signed transaction using an override paymaster token', async () => {
      mockRpc.sendTransaction = jest.fn().mockReturnValue({
        send: jest.fn().mockResolvedValue('signed-broadcast-sig')
      })

      const overrideConfig = {
        paymasterToken: { address: TEST_PAYMASTER_TOKEN_OVERRIDE }
      }
      const signedTx = await account.signTransaction({
        to: '9CXtfmGEtfjmtPKnq2QZcRzCiMzE9T8NQfRicJZetvk2',
        value: 1000000n
      }, overrideConfig)

      await expect(account.sendTransaction(signedTx, {
        ...overrideConfig,
        transactionMaxFee: 0n
      })).rejects.toThrow('Exceeded maximum fee cost for transaction operation.')
      expect(mockRpc.sendTransaction).not.toHaveBeenCalled()
    })

    test('should keep the configured paymaster token when the override sets it to undefined', async () => {
      mockRpc.sendTransaction = jest.fn().mockReturnValue({
        send: jest.fn().mockResolvedValue('signed-broadcast-sig')
      })

      const signedTx = await account.signTransaction({
        to: '9CXtfmGEtfjmtPKnq2QZcRzCiMzE9T8NQfRicJZetvk2',
        value: 1000000n
      })

      const result = await account.sendTransaction(signedTx, { paymasterToken: undefined })

      expect(result).toEqual({ hash: 'signed-broadcast-sig', fee: 5000n })
    })

    test('should reject an already-signed transaction whose paymaster token does not match the override', async () => {
      mockRpc.sendTransaction = jest.fn().mockReturnValue({
        send: jest.fn().mockResolvedValue('signed-broadcast-sig')
      })

      const signedTx = await account.signTransaction({
        to: '9CXtfmGEtfjmtPKnq2QZcRzCiMzE9T8NQfRicJZetvk2',
        value: 1000000n
      })

      const sending = account.sendTransaction(signedTx, {
        paymasterToken: { address: TEST_PAYMASTER_TOKEN_OVERRIDE },
        transactionMaxFee: 0n
      })

      await expect(sending).rejects.toThrow(NoSuchElementError)
      await expect(sending).rejects.toThrow('No gasless payment instruction found for the given paymaster token.')
      expect(mockRpc.sendTransaction).not.toHaveBeenCalled()
    })
  })

  describe('already-signed transactions that pay the paymaster more than once', () => {
    test('should quote the total of every payment', async () => {
      const signedTx = await createSignedTransactionPaying([5000n, 7000n])

      const { fee } = await account.quoteSendTransaction(signedTx)

      expect(fee).toBe(12000n)
    })

    test('should check the total of every payment against transactionMaxFee and not broadcast', async () => {
      mockRpc.sendTransaction = jest.fn().mockReturnValue({
        send: jest.fn().mockResolvedValue('signed-broadcast-sig')
      })

      const signedTx = await createSignedTransactionPaying([5000n, 7000n])

      const sending = account.sendTransaction(signedTx, { transactionMaxFee: 11999n })

      await expect(sending).rejects.toThrow(MaximumFeeExceededError)
      await expect(sending).rejects.toThrow('Exceeded maximum fee cost for transaction operation.')
      expect(mockRpc.sendTransaction).not.toHaveBeenCalled()
    })

    test('should send when the total of every payment equals transactionMaxFee', async () => {
      mockRpc.sendTransaction = jest.fn().mockReturnValue({
        send: jest.fn().mockResolvedValue('signed-broadcast-sig')
      })

      const signedTx = await createSignedTransactionPaying([5000n, 7000n])

      const result = await account.sendTransaction(signedTx, { transactionMaxFee: 12000n })

      expect(result).toEqual({ hash: 'signed-broadcast-sig', fee: 12000n })
      expect(mockRpc.sendTransaction).toHaveBeenCalledWith(getBase64EncodedWireTransaction(signedTx), { encoding: 'base64' })
    })
  })

  describe('quoteSendTransaction', () => {
    test('should quote an already-signed transaction without broadcasting', async () => {
      mockRpc.sendTransaction = jest.fn().mockReturnValue({
        send: jest.fn().mockResolvedValue('signed-broadcast-sig')
      })

      const signedTx = await account.signTransaction({
        to: '9CXtfmGEtfjmtPKnq2QZcRzCiMzE9T8NQfRicJZetvk2',
        value: 1000000n
      })

      mockPaymaster.signAndSendTransaction.mockClear()

      const { fee } = await account.quoteSendTransaction(signedTx)

      expect(fee).toBe(5000n)
      expect(mockRpc.sendTransaction).not.toHaveBeenCalled()
      expect(mockPaymaster.signAndSendTransaction).not.toHaveBeenCalled()
    })

    test('should quote the signed fee using an override paymaster token', async () => {
      const overrideConfig = {
        paymasterToken: { address: TEST_PAYMASTER_TOKEN_OVERRIDE }
      }
      const signedTx = await account.signTransaction({
        to: '9CXtfmGEtfjmtPKnq2QZcRzCiMzE9T8NQfRicJZetvk2',
        value: 1000000n
      }, overrideConfig)

      const { fee } = await account.quoteSendTransaction(signedTx, overrideConfig)

      expect(fee).toBe(5000n)
    })

    test('should keep the configured paymaster token when the override sets it to undefined', async () => {
      const signedTx = await account.signTransaction({
        to: '9CXtfmGEtfjmtPKnq2QZcRzCiMzE9T8NQfRicJZetvk2',
        value: 1000000n
      })

      const { fee } = await account.quoteSendTransaction(signedTx, { paymasterToken: undefined })

      expect(fee).toBe(5000n)
    })

    test('should reject the quote when the paymaster token does not match the signed transaction', async () => {
      const signedTx = await account.signTransaction({
        to: '9CXtfmGEtfjmtPKnq2QZcRzCiMzE9T8NQfRicJZetvk2',
        value: 1000000n
      }, { paymasterToken: { address: TEST_PAYMASTER_TOKEN_OVERRIDE } })

      const quoting = account.quoteSendTransaction(signedTx)

      await expect(quoting).rejects.toThrow(NoSuchElementError)
      await expect(quoting).rejects.toThrow('No gasless payment instruction found for the given paymaster token.')
    })
  })

  describe('signTransaction', () => {
    test('should throw if the paymaster returns a different transaction from the one the wallet signed', async () => {
      const otherTransaction = await account.signTransaction({ to: TEST_RECIPIENT_ADDRESS, value: 1n })

      mockPaymaster.signTransaction.mockResolvedValueOnce({
        signed_transaction: getBase64EncodedWireTransaction(otherTransaction),
        signer_pubkey: TEST_PAYMASTER_ADDRESS
      })

      const signing = account.signTransaction({ to: '9CXtfmGEtfjmtPKnq2QZcRzCiMzE9T8NQfRicJZetvk2', value: 1000000n })

      await expect(signing).rejects.toThrow(AssertionError)
      await expect(signing).rejects.toThrow('The paymaster returned a different transaction from the one the wallet signed.')
    })

    test('should return the transaction the wallet signed, with the paymaster signature added', async () => {
      const signedTx = await account.signTransaction({ to: '9CXtfmGEtfjmtPKnq2QZcRzCiMzE9T8NQfRicJZetvk2', value: 1000000n })

      const { transaction } = mockPaymaster.signTransaction.mock.calls.at(-1)[0]
      const { messageBytes } = getTransactionDecoder().decode(getBase64Encoder().encode(transaction))

      expect(Array.from(signedTx.messageBytes)).toEqual(Array.from(messageBytes))
      expect(Array.from(signedTx.signatures[TEST_PAYMASTER_ADDRESS])).toEqual(new Array(64).fill(1))
    })

    test("should throw if the paymaster's payment comes from another token account", async () => {
      // The wallet is the authority, as a delegate of the other account would be.
      mockPaymaster = createMockPaymaster(TEST_RECIPIENT_ADDRESS, TEST_ACCOUNT_ADDRESS)

      const delegateAccount = new WalletAccountSolanaGasless(TEST_SEED_PHRASE, "0'/0'", TEST_CONFIG)

      await expect(delegateAccount.signTransaction({ to: TEST_RECIPIENT_ADDRESS, value: 1000000n }))
        .rejects.toThrow(new ValueError("The paymaster's payment instruction does not pay from the wallet's own token account."))
      expect(mockPaymaster.signTransaction).not.toHaveBeenCalled()

      delegateAccount.dispose()
    })

    test('should throw if the transaction does not include the account among its signers', async () => {
      mockPaymaster = createMockPaymaster(TEST_ACCOUNT_ADDRESS, TEST_RECIPIENT_ADDRESS)

      const unsignedAccount = new WalletAccountSolanaGasless(TEST_SEED_PHRASE, "0'/0'", TEST_CONFIG)

      await expect(unsignedAccount.signTransaction({
        version: 0,
        instructions: [],
        lifetimeConstraint: {
          blockhash: '6JbYxigC1rn83PMHZait5FHHpC3YqUMacnVJWFwfoayQ',
          lastValidBlockHeight: 1000000n
        }
      }))
        .rejects.toThrow(new ValueError('The transaction does not include this signer among its signatures.'))

      unsignedAccount.dispose()
    })

    test('should sign a transaction without broadcasting, then broadcast it manually via the rpc', async () => {
      mockRpc.sendTransaction = jest.fn().mockReturnValue({
        send: jest.fn().mockResolvedValue('manual-broadcast-sig-xyz')
      })

      const TRANSACTION = {
        to: '9CXtfmGEtfjmtPKnq2QZcRzCiMzE9T8NQfRicJZetvk2',
        value: 1000000n
      }

      const signedTx = await account.signTransaction(TRANSACTION)

      expect(isFullySignedTransaction(signedTx)).toBe(true)

      const encoded = getBase64EncodedWireTransaction(signedTx)
      const hash = await mockRpc.sendTransaction(encoded, { encoding: 'base64' }).send()

      expect(hash).toBe('manual-broadcast-sig-xyz')
    })

    test('should throw if transaction fee exceeds the transaction max fee configuration', async () => {
      const limitedAccount = new WalletAccountSolanaGasless(
        TEST_SEED_PHRASE,
        "0'/0'",
        { ...TEST_CONFIG, transactionMaxFee: 0n }
      )

      await expect(
        limitedAccount.signTransaction({
          to: '9CXtfmGEtfjmtPKnq2QZcRzCiMzE9T8NQfRicJZetvk2',
          value: 1000000n
        })
      ).rejects.toThrow('Exceeded maximum fee cost for transaction operation.')
    })

    test('should allow a fee exactly equal to transactionMaxFee', async () => {
      const limitedAccount = new WalletAccountSolanaGasless(
        TEST_SEED_PHRASE,
        "0'/0'",
        { ...TEST_CONFIG, transactionMaxFee: 5000n }
      )

      const signedTx = await limitedAccount.signTransaction({
        to: '9CXtfmGEtfjmtPKnq2QZcRzCiMzE9T8NQfRicJZetvk2',
        value: 1000000n
      })

      expect(signedTx).toBeTruthy()
    })

    test('should allow a fee below transactionMaxFee', async () => {
      const limitedAccount = new WalletAccountSolanaGasless(
        TEST_SEED_PHRASE,
        "0'/0'",
        { ...TEST_CONFIG, transactionMaxFee: 5001n }
      )

      const signedTx = await limitedAccount.signTransaction({
        to: '9CXtfmGEtfjmtPKnq2QZcRzCiMzE9T8NQfRicJZetvk2',
        value: 1000000n
      })

      expect(signedTx).toBeTruthy()
    })

    test('should reject signing when the payment instruction amount exceeds transactionMaxFee', async () => {
      mockPaymaster.getPaymentInstruction.mockImplementation(async () => {
        const [paymasterTokenAccount] = await findAssociatedTokenPda({
          mint: address(TEST_PAYMASTER_TOKEN),
          owner: address(TEST_PAYMASTER_ADDRESS),
          tokenProgram: TOKEN_PROGRAM_ADDRESS
        })

        const [sourceTokenAccount] = await findAssociatedTokenPda({
          mint: address(TEST_PAYMASTER_TOKEN),
          owner: address(TEST_ACCOUNT_ADDRESS),
          tokenProgram: TOKEN_PROGRAM_ADDRESS
        })

        return {
          payment_amount: '1',
          payment_instruction: getTransferInstruction({
            source: sourceTokenAccount,
            destination: paymasterTokenAccount,
            authority: address(TEST_ACCOUNT_ADDRESS),
            amount: 1_000_000_000n
          })
        }
      })

      const limitedAccount = new WalletAccountSolanaGasless(
        TEST_SEED_PHRASE,
        "0'/0'",
        { ...TEST_CONFIG, transactionMaxFee: 5000n }
      )

      await expect(
        limitedAccount.signTransaction({
          to: '9CXtfmGEtfjmtPKnq2QZcRzCiMzE9T8NQfRicJZetvk2',
          value: 1000000n
        })
      ).rejects.toThrow('Exceeded maximum fee cost for transaction operation.')
      expect(mockPaymaster.signTransaction).not.toHaveBeenCalled()
    })

    test('should reject signing when the payment instruction destination is not the paymaster ATA', async () => {
      mockPaymaster.getPaymentInstruction.mockImplementation(async () => {
        const [attackerTokenAccount] = await findAssociatedTokenPda({
          mint: address(TEST_PAYMASTER_TOKEN),
          owner: address(TEST_RECIPIENT_ADDRESS),
          tokenProgram: TOKEN_PROGRAM_ADDRESS
        })

        const [sourceTokenAccount] = await findAssociatedTokenPda({
          mint: address(TEST_PAYMASTER_TOKEN),
          owner: address(TEST_ACCOUNT_ADDRESS),
          tokenProgram: TOKEN_PROGRAM_ADDRESS
        })

        return {
          payment_amount: '1',
          payment_instruction: getTransferInstruction({
            source: sourceTokenAccount,
            destination: attackerTokenAccount,
            authority: address(TEST_ACCOUNT_ADDRESS),
            amount: 1n
          })
        }
      })

      const limitedAccount = new WalletAccountSolanaGasless(
        TEST_SEED_PHRASE,
        "0'/0'",
        { ...TEST_CONFIG, transactionMaxFee: 5000n }
      )

      await expect(
        limitedAccount.signTransaction({
          to: '9CXtfmGEtfjmtPKnq2QZcRzCiMzE9T8NQfRicJZetvk2',
          value: 1000000n
        })
      ).rejects.toThrow('Invalid payment instruction from paymaster.')
      expect(mockPaymaster.signTransaction).not.toHaveBeenCalled()
    })

    test('should sign a payment instruction padded by the configured paymentBufferBps', async () => {
      const bufferedAccount = new WalletAccountSolanaGasless(
        TEST_SEED_PHRASE,
        "0'/0'",
        { ...TEST_CONFIG, paymentBufferBps: 100n }
      )

      const signedTx = await bufferedAccount.signTransaction({
        to: TEST_RECIPIENT_ADDRESS,
        value: 1000000n
      })

      const [[{ transaction }]] = mockPaymaster.signTransaction.mock.calls

      expect(decodePaymentAmount(transaction)).toBe(5050n)
      expect(decodePaymentAmount(getBase64EncodedWireTransaction(signedTx))).toBe(5050n)
    })

    test('should throw when signing a transaction after disposal', async () => {
      const account = new WalletAccountSolanaGasless(
        TEST_SEED_PHRASE,
        "0'/0'",
        TEST_CONFIG
      )

      account.dispose()

      await expect(
        account.signTransaction({
        to: '9CXtfmGEtfjmtPKnq2QZcRzCiMzE9T8NQfRicJZetvk2',
        value: 1000000n
        })
      ).rejects.toThrow('The wallet account has been disposed.')
    })

    test('should request signing with the configured paymaster as signer', async () => {
      await account.signTransaction({
        to: '9CXtfmGEtfjmtPKnq2QZcRzCiMzE9T8NQfRicJZetvk2',
        value: 1000000n
      })

      expect(mockPaymaster.signTransaction).toHaveBeenCalledWith(
        expect.objectContaining({
          signer_key: TEST_PAYMASTER_ADDRESS
        })
      )
    })

  })

  describe('transfer', () => {
    let wallet
    let account

    beforeEach(async () => {
      mockRpc = createMockRpcWithRecipientAta()
      mockPaymaster = createMockPaymaster()
      wallet = new WalletManagerSolanaGasless(TEST_SEED_PHRASE, TEST_CONFIG)
      account = await wallet.getAccount(0)
    })

    afterEach(() => {
      account.dispose()
      account = undefined
      wallet.dispose()
      wallet = undefined
    })

    test('should throw if account is disposed', async () => {
        const tempAccount = new WalletAccountSolanaGasless(
          TEST_SEED_PHRASE,
          "0'/0'",
          TEST_CONFIG
        )
        tempAccount.dispose()

        await expect(
          tempAccount.transfer({
            token: TEST_PAYMASTER_TOKEN,
            recipient: TEST_RECIPIENT_ADDRESS,
            amount: 1000n
          })
        ).rejects.toThrow('The wallet account has been disposed.')
    })

    test('should throw if amount exceeds u64 maximum', async () => {
        await expect(
          account.transfer({
            token: TEST_PAYMASTER_TOKEN,
            recipient: TEST_RECIPIENT_ADDRESS,
            amount: 0xffffffffffffffffn + 1n
          })
        ).rejects.toThrow('Amount exceeds u64 maximum value')
    })

    test('should throw if number amount exceeds safe integer', async () => {
        await expect(
          account.transfer({
            token: TEST_PAYMASTER_TOKEN,
            recipient: TEST_RECIPIENT_ADDRESS,
            amount: Number.MAX_SAFE_INTEGER + 1
          })
        ).rejects.toThrow('Amount exceeds safe integer range')
    })

    test('should throw if transfer fee exceeds the transfer max fee configuration', async () => {
        const limitedAccount = new WalletAccountSolanaGasless(
          TEST_SEED_PHRASE,
          "0'/0'",
          {
            ...TEST_CONFIG,
            transferMaxFee: 1000n
          }
        )

        await expect(
          limitedAccount.transfer({
            token: TEST_PAYMASTER_TOKEN,
            recipient: TEST_RECIPIENT_ADDRESS,
            amount: 1000n
          })
        ).rejects.toThrow('Exceeded maximum fee cost')
    })

    test('should throw if transfer fee exceeds the transfer max fee override', async () => {
        await expect(
          account.transfer({
            token: TEST_PAYMASTER_TOKEN,
            recipient: TEST_RECIPIENT_ADDRESS,
            amount: 1000n
          }, {
            transferMaxFee: 1000n
          })
        ).rejects.toThrow('Exceeded maximum fee cost')
    })

    test('should reject a transfer when the payment instruction pays an attacker-controlled token account', async () => {
      mockPaymaster.getPaymentInstruction.mockImplementation(async () => {
        const [attackerTokenAccount] = await findAssociatedTokenPda({
          mint: address(TEST_PAYMASTER_TOKEN),
          owner: address(TEST_RECIPIENT_ADDRESS),
          tokenProgram: TOKEN_PROGRAM_ADDRESS
        })

        const [sourceTokenAccount] = await findAssociatedTokenPda({
          mint: address(TEST_PAYMASTER_TOKEN),
          owner: address(TEST_ACCOUNT_ADDRESS),
          tokenProgram: TOKEN_PROGRAM_ADDRESS
        })

        return {
          payment_amount: '1',
          payment_instruction: getTransferInstruction({
            source: sourceTokenAccount,
            destination: attackerTokenAccount,
            authority: address(TEST_ACCOUNT_ADDRESS),
            amount: 1n
          })
        }
      })

      await expect(
        account.transfer({
          token: TEST_PAYMASTER_TOKEN,
          recipient: TEST_RECIPIENT_ADDRESS,
          amount: 1000n
        }, {
          transferMaxFee: 5000n
        })
      ).rejects.toThrow('Invalid payment instruction from paymaster.')
      expect(mockPaymaster.signAndSendTransaction).not.toHaveBeenCalled()
    })

    test('should pay the fee padded by paymentBufferBps and capped at transferMaxFee', async () => {
      const result = await account.transfer({
        token: TEST_PAYMASTER_TOKEN,
        recipient: TEST_RECIPIENT_ADDRESS,
        amount: 1000000n
      }, { paymentBufferBps: 100, transferMaxFee: 5010n, transactionMaxFee: 5001n })

      const [[{ transaction }]] = mockPaymaster.signAndSendTransaction.mock.calls

      expect(result).toEqual({ hash: DUMMY_SIGNATURE, fee: 5010n })
      expect(decodePaymentAmount(transaction)).toBe(5010n)
    })

    test('should successfully transfer tokens', async () => {
        const result = await account.transfer({
          token: TEST_PAYMASTER_TOKEN,
          recipient: TEST_RECIPIENT_ADDRESS,
          amount: 1000000n
        })
        expect(result).toEqual({
          hash: DUMMY_SIGNATURE,
          fee: 5000n
        })
        expect(mockPaymaster.signAndSendTransaction).toHaveBeenCalled()
    })

    test('should return the transfer signature once Kora has sent the transaction, without waiting for confirmation', async () => {
        const result = await account.transfer({
          token: TEST_PAYMASTER_TOKEN,
          recipient: TEST_RECIPIENT_ADDRESS,
          amount: 1000000n
        })

        expect(mockPaymaster.signAndSendTransaction).toHaveBeenCalledTimes(1)
        expect(mockPaymaster.signAndSendTransaction).toHaveBeenCalledWith({
          transaction: 'AgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADQri89TPpJQW1TnrXHS1bXVpYipIWBVNm1j+0vsQX2XgKZp/KpSz7dqWcNRLvk++UJOGJu6DknJ5Edj7AmwV4JgAIBAQax50d8Np37a9HpYySMW+7FKAu5KmMS88QibIo8envDySsscVws8k21fpWkTfNMtCTeJGDobE9uvnumK1dIMN4ZFCx0QgXqlc/5UgVYYckMhNAc0ttjwDEOQ/ViFuN1iWBqz2W9aQJYQE/tfM3MFI7oV4MRq/CjCyJT+GMhzsrlm/cIpzOfuXbvO9tFYjKiPNyDK8onQq3CLVKaO5O9ibVoBt324ddloZPZy+FGzut5rBy0he1fWzeROoz1hX7/AKn4MVj9oj0GhvgelnsCcWSnzXDgmWg4Zmd1C2pWXw/mIgIFAwMEAQkDQEIPAAAAAAAFAwMCAQkDiBMAAAAAAAAA',
          signer_key: TEST_PAYMASTER_ADDRESS,
          respond_after: 'sent'
        })
        expect(result).toEqual({ hash: DUMMY_SIGNATURE, fee: 5000n })
    })
  })

  describe('toReadOnlyAccount', () => {
    test('should create a read-only account from full account', async () => {
      const readOnlyAccount = await account.toReadOnlyAccount()

      expect(readOnlyAccount).toBeInstanceOf(WalletAccountReadOnlySolanaGasless)
      expect(readOnlyAccount).not.toBeInstanceOf(WalletAccountSolanaGasless)
    })
  })
  describe('signers', () => {
    const TRANSACTION = {
      to: TEST_RECIPIENT_ADDRESS,
      value: 1000000n
    }

    const SIGNED_TRANSACTION = 'AgEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQHEla2PXBlRIfeyi6qvAfiCTY4MsQrviaIi3PeEgI4ktxE9j69CWEx+uOG+yvGNvlOV1Ci5kmYWPg00AOGEQMwMgAIAAgex50d8Np37a9HpYySMW+7FKAu5KmMS88QibIo8envDySsscVws8k21fpWkTfNMtCTeJGDobE9uvnumK1dIMN4ZFCx0QgXqlc/5UgVYYckMhNAc0ttjwDEOQ/ViFuN1iWA5Itbh5YQ8EumAfmOUeVRzI/h293Wv08BTXjpZJHA6/mrPZb1pAlhAT+18zcwUjuhXgxGr8KMLIlP4YyHOyuWbAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAG3fbh12Whk9nL4UbO63msHLSF7V9bN5E6jPWFfv8AqfgxWP2iPQaG+B6WewJxZKfNcOCZaDhmZ3ULalZfD+YiAgUCAQMMAgAAAEBCDwAAAAAABgMEAgEJA4gTAAAAAAAAAA=='

    afterEach(() => {
      jest.restoreAllMocks()
    })

    test('should use the given signer as the account owner', async () => {
      const signer = new PrivateKeySignerSolana(TEST_PRIVATE_KEY)

      const signerAccount = new WalletAccountSolanaGasless(signer, TEST_CONFIG)

      expect(signerAccount.path).toBeNull()
      expect(signerAccount.keyPair).toEqual(signer.keyPair)
      expect(await signerAccount.getAddress()).toBe(TEST_ACCOUNT_ADDRESS)

      signer.dispose()
    })

    test('should create the first account from a seed and a configuration', () => {
      const seedAccount = new WalletAccountSolanaGasless(TEST_SEED_PHRASE, TEST_CONFIG)

      expect(seedAccount.path).toBe("m/44'/501'/0'/0'")

      seedAccount.dispose()
    })

    test('should sign a transaction through a private key signer', async () => {
      const signerAccount = WalletAccountSolanaGasless.fromPrivateKey(TEST_PRIVATE_KEY, TEST_CONFIG)

      const signedTransaction = await signerAccount.signTransaction(TRANSACTION)

      expect(getBase64EncodedWireTransaction(signedTransaction)).toBe(SIGNED_TRANSACTION)

      signerAccount.dispose()
    })

    test('should not dispose a signer it does not own', () => {
      const signer = new PrivateKeySignerSolana(TEST_PRIVATE_KEY)

      const signerAccount = new WalletAccountSolanaGasless(signer, TEST_CONFIG)

      signerAccount.dispose()

      expect(signerAccount.disposed).toBe(true)
      expect(signer.disposed).toBe(false)

      signer.dispose()
    })

    test('should dispose the signer if the shouldWipeSignerOnDisposal option is set', () => {
      const signer = new PrivateKeySignerSolana(TEST_PRIVATE_KEY)

      const signerAccount = new WalletAccountSolanaGasless(signer, { ...TEST_CONFIG, shouldWipeSignerOnDisposal: true })

      signerAccount.dispose()

      expect(signer.disposed).toBe(true)
    })

    test('should throw a disposal error after disposal', async () => {
      const signerAccount = WalletAccountSolanaGasless.fromPrivateKey(TEST_PRIVATE_KEY, TEST_CONFIG)

      signerAccount.dispose()

      await expect(signerAccount.sign('test message')).rejects.toThrow(new DisposalError('The wallet account has been disposed.'))
    })

    test('should create an account from a private key that owns its signer', async () => {
      const signerAccount = WalletAccountSolanaGasless.fromPrivateKey(TEST_PRIVATE_KEY, TEST_CONFIG)

      expect(signerAccount.path).toBeNull()
      expect(await signerAccount.getAddress()).toBe(TEST_ACCOUNT_ADDRESS)

      signerAccount.dispose()

      expect(signerAccount.keyPair.privateKey).toBeNull()
    })

    test('should dispose the private key signer if the account cannot be created', () => {
      const { paymasterAddress, ...config } = TEST_CONFIG

      const dispose = jest.spyOn(PrivateKeySignerSolana.prototype, 'dispose')

      expect(() => WalletAccountSolanaGasless.fromPrivateKey(TEST_PRIVATE_KEY, config))
        .toThrow('Missing required paymaster token configuration fields: paymasterAddress.')

      expect(dispose).toHaveBeenCalledTimes(1)
    })

    test('should dispose the seed signer if the account cannot be created', () => {
      const { paymasterAddress, ...config } = TEST_CONFIG

      const dispose = jest.spyOn(SeedSignerSolana.prototype, 'dispose')

      expect(() => new WalletAccountSolanaGasless(TEST_SEED_PHRASE, "0'/0'", config))
        .toThrow('Missing required paymaster token configuration fields: paymasterAddress.')

      expect(dispose).toHaveBeenCalledTimes(1)
    })

    test('should throw if the derivation path is not a valid BIP-32 path', () => {
      expect(() => new WalletAccountSolanaGasless(TEST_SEED_PHRASE, "a'/b'", TEST_CONFIG))
        .toThrow(new ValueError('The derivation path is not a valid BIP-32 path.'))
    })

    test('should throw if a child path is not hardened', () => {
      expect(() => new WalletAccountSolanaGasless(TEST_SEED_PHRASE, "0'/0", TEST_CONFIG))
        .toThrow(new ValueError('In Solana, every child path in a derivation path must be hardened.'))
    })

    test('should throw if the raw seed is not between 16 and 64 bytes', () => {
      expect(() => new WalletAccountSolanaGasless(new Uint8Array(8), TEST_CONFIG))
        .toThrow('The seed must be between 16 and 64 bytes.')
    })

    test('should throw if the paymaster url list is empty', () => {
      expect(() => new WalletAccountSolanaGasless(TEST_SEED_PHRASE, { ...TEST_CONFIG, paymasterUrl: [] }))
        .toThrow(new ValueError("The 'paymasterUrl' option cannot be set to an empty list."))
    })

    test('should throw if the paymaster url list is empty when created from a private key', () => {
      expect(() => WalletAccountSolanaGasless.fromPrivateKey(TEST_PRIVATE_KEY, { ...TEST_CONFIG, paymasterUrl: [] }))
        .toThrow(new ValueError("The 'paymasterUrl' option cannot be set to an empty list."))
    })

    test('should throw if the private key is neither a 32-byte key nor a 64-byte secret key', () => {
      expect(() => WalletAccountSolanaGasless.fromPrivateKey('abcd', TEST_CONFIG))
        .toThrow(new ValueError('The private key must be a 32-byte key (hex or bytes) or a 64-byte secret key (base58 or bytes).'))
    })

    test('should throw if the secret key\'s public half does not match its private half', () => {
      const secretKey = new Uint8Array(64)

      secretKey.set(Buffer.from(TEST_PRIVATE_KEY, 'hex'))

      expect(() => WalletAccountSolanaGasless.fromPrivateKey(secretKey, TEST_CONFIG))
        .toThrow(new ValueError('The secret key\'s public key does not match its private key.'))
    })

    describe('with a signer that only exposes its address through getAddress', () => {
      let signer
      let leafSigner

      beforeEach(async () => {
        signer = new DeferredAddressSignerSolana(new SeedSignerSolana(TEST_SEED_PHRASE))
        leafSigner = await signer.derive("0'/0'")
      })

      afterEach(() => {
        leafSigner.dispose()
        signer.dispose()
      })

      test('should resolve the address of an account derived with getAccountByPath', async () => {
        wallet.addSigner('deferred', signer)

        const deferredAccount = await wallet.getAccountByPath("0'/0'", { signerName: 'deferred' })

        expect(await deferredAccount.getAddress()).toBe(TEST_ACCOUNT_ADDRESS)
      })

      test('should resolve the address of an account returned for a signer name', async () => {
        wallet.addSigner('deferred-leaf', leafSigner)

        const deferredAccount = await wallet.getAccount('deferred-leaf')

        expect(await deferredAccount.getAddress()).toBe(TEST_ACCOUNT_ADDRESS)
      })

      test('should read the balance at the resolved address', async () => {
        mockRpc.getBalance = jest.fn().mockReturnValue({
          send: jest.fn().mockResolvedValue({ value: 123n })
        })

        const deferredAccount = new WalletAccountSolanaGasless(leafSigner, TEST_CONFIG)

        expect(await deferredAccount.getBalance()).toBe(123n)
        expect(mockRpc.getBalance).toHaveBeenCalledWith(TEST_ACCOUNT_ADDRESS, { commitment: 'processed' })
      })

      test('should sign a transaction', async () => {
        const deferredAccount = new WalletAccountSolanaGasless(leafSigner, TEST_CONFIG)

        const signedTransaction = await deferredAccount.signTransaction(TRANSACTION)

        expect(getBase64EncodedWireTransaction(signedTransaction)).toBe(SIGNED_TRANSACTION)
      })
    })
  })
})
