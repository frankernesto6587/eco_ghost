import { ApiPropertyOptional, ApiProperty, IntersectionType } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, ArrayUnique, Equals, IsArray, IsEnum, IsIn, IsInt, IsObject, IsOptional, IsString, MaxLength, Min, MinLength, ValidateNested } from 'class-validator';
import { TransactionStatus } from '@prisma/client';
import { UpdateTransactionDto } from '../../transactions/dto';

export class ApprovalQueryDto {
  @ApiPropertyOptional({ description: 'Última solicitud de la página anterior' })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  cursor?: string;

  @ApiPropertyOptional({ enum: ['review', 'mine'], default: 'review', description: 'review: lo que espera revision (propietario/admin). mine: lo que envie yo.' })
  @IsOptional()
  @IsIn(['review', 'mine'])
  scope?: 'review' | 'mine' = 'review';

  @ApiPropertyOptional({ description: 'Comma-separated: PENDING,REJECTED,APPROVED. Por defecto: review → PENDING; mine → PENDING,REJECTED' })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.split(',').filter(Boolean) : value))
  @IsArray()
  @IsEnum(TransactionStatus, { each: true })
  status?: TransactionStatus[];
}

export class ApprovalVersionDto {
  @ApiPropertyOptional({ description: 'Obligatoria en solicitudes interpretadas por IA' })
  @IsOptional()
  @IsInt()
  @Min(1)
  version?: number;
}

export class EditApprovalDto extends IntersectionType(UpdateTransactionDto, ApprovalVersionDto) {}

export class ApproveDto extends ApprovalVersionDto {
  @ApiPropertyOptional({ type: UpdateTransactionDto, description: 'Correcciones antes de aprobar (mismo formato que editar un movimiento)' })
  @IsOptional()
  @ValidateNested()
  @Type(() => UpdateTransactionDto)
  edits?: UpdateTransactionDto;
}

export class RejectDto extends ApprovalVersionDto {
  @ApiProperty({ example: 'Fue con la tarjeta, no en efectivo' })
  @IsString()
  @MinLength(3)
  @MaxLength(1000)
  reason: string;
}

export class ApprovalRefDto {
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  id: string;

  @IsInt()
  @Min(1)
  version: number;
}

export class BatchApproveDto {
  @ApiProperty({ type: Boolean })
  // No convertir "false" en true con enableImplicitConversion de ValidationPipe.
  @Transform(({ obj }) => obj.confirmed)
  @Equals(true)
  confirmed: boolean;

  @ApiProperty({ type: [ApprovalRefDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ArrayUnique((ref: ApprovalRefDto) => ref?.id)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => ApprovalRefDto)
  items: ApprovalRefDto[];
}
