import { ValidationPipe } from '@nestjs/common';

import { CreatePaymentDto } from './create-payment.dto';

/** R4-3: the return URL is server-built; a client-sent callbackUrl is refused, not ignored. */
describe('CreatePaymentDto', () => {
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  });
  const meta = { type: 'body' as const, metatype: CreatePaymentDto };

  it('rejects callbackUrl', async () => {
    await expect(
      pipe.transform(
        {
          amount: 10,
          currency: 'SAR',
          customerId: '11111111-1111-4111-8111-111111111111',
          callbackUrl: 'https://evil.example',
        },
        meta,
      ),
    ).rejects.toMatchObject({ status: 400 });
  });
});
