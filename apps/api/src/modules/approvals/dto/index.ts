import { ApiPropertyOptional, ApiProperty, IntersectionType, PickType } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, ArrayUnique, Equals, IsArray, IsEnum, IsIn, IsInt, IsObject, IsOptional, IsString, MaxLength, Min, MinLength, ValidateNested } from 'class-validator';
import { TransactionStatus } from '@prisma/client';
import { UpdateTransactionDto } from '../../transactions/dto';

export class CorrectionVisibilityDto {
  @ApiPropertyOptional({ description: 'Incluir solicitudes de modificación de operaciones aprobadas' })
  @IsOptional()
  @Transform(({ obj }) => obj.includeCorrections === 'true' ? true :
    obj.includeCorrections === 'false' ? false : obj.includeCorrections)
  @IsIn([true, false])
  includeCorrections?: boolean;
}

export class ApprovalQueryDto extends CorrectionVisibilityDto {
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

// Contrato independiente de la edición normal. Ni el tipo ni la procedencia
// de la operación pueden cambiar y siempre se exige una versión concreta.
export class CorrectionEditsDto extends PickType(UpdateTransactionDto, [
  'date', 'description', 'amount', 'notes', 'accountId', 'categoryId', 'toAccountId', 'toAmount',
] as const) {
  // Con la conversión implícita global, true se convertiría en un centavo.
  @Transform(({ obj }) => obj.amount)
  declare amount?: number;

  @Transform(({ obj }) => obj.toAmount)
  declare toAmount?: number;
}

export class CorrectionVersionDto extends PickType(ApprovalRefDto, ['version'] as const) {
  @Transform(({ obj }) => obj.version)
  declare version: number;
}

export class ProposeCorrectionDto extends CorrectionVersionDto {
  @IsObject()
  @ValidateNested()
  @Type(() => CorrectionEditsDto)
  edits: CorrectionEditsDto;
}

export class RejectCorrectionDto extends IntersectionType(CorrectionVersionDto, PickType(RejectDto, ['reason'] as const)) {}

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
