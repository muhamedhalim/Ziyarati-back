import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';

/** Communication DTOs (spec 020, T151, T152). No tenant, environment, status or payer field. */

export class CommunicationAttachmentDto {
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  title!: string;

  @IsString()
  @MaxLength(100)
  mimeType!: string;

  /** Base64 of the file. The size limit is enforced by the service (planning value, not an NPHIES limit). */
  @IsString()
  @MaxLength(4_000_000)
  dataBase64!: string;
}

export class RespondCommunicationDto {
  @IsIn(['CLAIM', 'AUTHORIZATION'])
  aboutType!: 'CLAIM' | 'AUTHORIZATION';

  @IsUUID()
  aboutId!: string;

  /** The inbox item being answered; omitted for a provider-initiated message. */
  @IsOptional()
  @IsUUID()
  inReplyToCommunicationId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  text?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5)
  @ValidateNested({ each: true })
  @Type(() => CommunicationAttachmentDto)
  attachments?: CommunicationAttachmentDto[];
}

export class ListCommunicationsQueryDto {
  @IsOptional()
  @IsIn(['OPEN', 'RESPONDED', 'CLOSED'])
  status?: string;

  @IsOptional()
  @IsIn(['INBOUND_REQUEST', 'OUTBOUND'])
  direction?: string;
}
